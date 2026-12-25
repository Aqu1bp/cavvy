// Which model answers, how hard it thinks, and fast service.

import { EFFORT_LEVELS, effortFor, isEffort, type Effort, updateSettings } from "../config/settings";
import { formatPrice, formatTokens } from "../providers/pricing";
import { type ProviderDef, allProviders, getProvider } from "../providers/registry";
import { type ModelInfo, modelRef, parseModelRef } from "../providers/types";
import { bold, theme, truncate } from "../ui/ansi";
import type { App } from "../ui/app";
import type { SelectItem } from "../ui/components";
import { SelectDialog } from "../ui/dialogs";
import { runCommand } from "./index";
import { ago, confirm, withProgress } from "./shared";

export function providerOrder(id: string): number {
    const idx = allProviders().findIndex((p) => p.id === id);
    return idx < 0 ? 999 : idx;
}

export function modelDetail(m: ModelInfo): string {
    const def = getProvider(m.provider);
    if (def?.kind === "agent") return `runs in your ${def.name}`;
    return [m.contextWindow ? `${formatTokens(m.contextWindow)} ctx` : "", formatPrice(m)].filter(Boolean).join(" · ");
}

/** What adding a provider involves, for the "Add a provider" rows. */
export function addDescription(p: ProviderDef): string {
    if (p.auth === "gcloud") return "set up with gcloud (Google Cloud billing and credits)";
    if (p.id === "claude-code") return "your Claude subscription, through your installed Claude Code";
    if (p.id === "codex") return "your ChatGPT plan, through your installed Codex CLI";
    if (p.auth === "cli") return `through your installed ${p.name}, signed in its own way`;
    return "add an API key";
}

export async function modelItems(app: App): Promise<SelectItem<string>[]> {
    const items: SelectItem<string>[] = [];
    const listings = [...app.listings].sort((a, b) => providerOrder(a.provider.id) - providerOrder(b.provider.id));
    for (const l of listings) {
        const p = l.provider;
        if (l.status === "offline") continue; // local server not running
        const group = `${p.name}${l.status === "cached" && l.fetchedAt ? theme.subtle(`  · cached ${ago(l.fetchedAt)}`) : ""}`;
        if (l.status === "error") {
            items.push({ label: theme.error(`⚠ ${truncate(l.error ?? "could not list models", 90)}`), value: "", disabled: true, group: p.name });
            continue;
        }
        for (const m of l.models) {
            const named = m.name && m.name !== m.id;
            items.push({
                label: named ? m.name! : m.id,
                value: modelRef(m),
                description: named ? m.id : undefined,
                detail: modelDetail(m),
                group,
                keywords: `${p.id} ${p.name} ${m.id}`,
            });
        }
    }
    // Providers without a key: picking one starts /login for it.
    const have = new Set(listings.map((l) => l.provider.id));
    const missing = allProviders().filter((p) => p.requiresKey && !have.has(p.id));
    for (const p of missing) items.push({ label: theme.muted(`+ ${p.name}`), value: `login:${p.id}`, description: addDescription(p), group: "Add a provider", keywords: `${p.id} ${p.name} login${p.auth === "cli" ? " subscription plan" : ""}` });
    return items;
}

function effortLine(m: ModelInfo | undefined, effort: Effort | undefined): string {
    const e = effortFor(m, effort);
    const levels = m?.effortLevels?.length ? m.effortLevels : EFFORT_LEVELS;
    return `${theme.muted("Effort:")} ${e ? theme.permission(`◀ ${e} ▶`) : theme.permission("◀ model default ▶")}${m?.effortLevels?.length ? theme.subtle(`  (${m.id} supports ${levels.join(", ")})`) : ""}`;
}

/** The efforts to pick from for `m`: the steps, and persistent where it lists it. */
const effortsFor = (m: ModelInfo | undefined): Effort[] => (effortFor(m, "persistent") ? [...EFFORT_LEVELS, "persistent"] : EFFORT_LEVELS);

function cycleEffort(m: ModelInfo | undefined, cur: Effort | undefined, dir: 1 | -1): Effort | undefined {
    const order: (Effort | undefined)[] = [undefined, ...effortsFor(m)];
    const idx = order.indexOf(cur);
    return order[(idx + dir + order.length) % order.length];
}

export function findModel(app: App, query: string): { ref?: string; matches: ModelInfo[] } {
    const q = query.trim();
    const parsed = parseModelRef(q);
    if (parsed && getProvider(parsed.provider)) return { ref: q, matches: [] };
    const all = app.listings.flatMap((l) => l.models);
    const exact = all.filter((m) => m.id === q || m.id.endsWith("/" + q));
    if (exact.length === 1) return { ref: modelRef(exact[0]!), matches: exact };
    const loose = all.filter((m) => m.id.toLowerCase().includes(q.toLowerCase()) || (m.name ?? "").toLowerCase().includes(q.toLowerCase()));
    if (loose.length === 1) return { ref: modelRef(loose[0]!), matches: loose };
    return { matches: exact.length ? exact : loose };
}

export async function modelCommand(app: App, args: string) {
    if (!app.listings.length) {
        await withProgress(app, [theme.permission(bold("Loading models")), theme.muted("Asking each configured provider for its model list…")], () => app.refreshListings());
    }
    if (args) {
        const { ref, matches } = findModel(app, args);
        if (ref) {
            await app.setModel(ref, { persist: true });
            return;
        }
        if (!matches.length) {
            app.notice(`No model matches "${args}". Run /model to browse, or use provider:model (e.g. anthropic:claude-opus-5-5).`, "error");
            return;
        }
        app.notice(`"${args}" matches ${matches.length} models; pick one below.`, "info");
    }
    const items = await modelItems(app);
    if (!items.some((i) => !i.disabled && !i.value.startsWith("login:"))) {
        app.notice("No models available yet. Add an API key with /login (Anthropic, OpenAI, Gemini, OpenRouter, Groq, DeepSeek, xAI, Mistral, …), use your Claude or ChatGPT subscription with /login claude-code or /login codex, or start Ollama / LM Studio.", "warn");
        if (await confirm(app, "Add an API key now?")) await runCommand(app, "/login");
        return;
    }
    const current = app.model ? modelRef(app.model) : undefined;
    /** As picked here: nothing runs at it until the dialog closes. */
    let effort = app.settings.effort;
    let refreshing = false;
    /** The model of the row it's on: that's the one Enter picks. */
    const listed = (ref: string | undefined) => app.listings.flatMap((l) => l.models).find((x) => modelRef(x) === ref) ?? app.model;
    const d: SelectDialog<string> = new SelectDialog<string>({
        title: "Select model",
        header: [theme.muted("All models from every provider you have a key for. Type to filter.")],
        about: (on) => effortLine(listed(on), effort),
        items,
        initial: Math.max(0, items.findIndex((i) => i.value === current)),
        searchable: true,
        current: (v) => v === current,
        maxRows: 18,
        hint: "↑↓ select · type to filter · ←→ effort · ctrl+r refresh · enter confirm · esc cancel",
        onExtraKey: (k, dlg) => {
            if (k.name === "left" || k.name === "right") {
                const m = listed(dlg.list.current()?.value);
                effort = cycleEffort(m, effortFor(m, effort), k.name === "right" ? 1 : -1);
                return true;
            }
            if (k.ctrl && k.name === "r" && !refreshing) {
                refreshing = true;
                dlg.header[0] = theme.muted("Refreshing model lists…");
                void app.refreshListings(true).then(async () => {
                    dlg.list.items = await modelItems(app);
                    dlg.list.setQuery(dlg.list.query);
                    dlg.header[0] = theme.muted(`Refreshed ${new Date().toLocaleTimeString()}. Type to filter.`);
                    refreshing = false;
                    app.renderLive();
                });
                return true;
            }
            return false;
        },
    });
    // Pull fresh lists in the background if anything is stale; update the open picker.
    void app.refreshListings().then(async () => {
        if (refreshing) return;
        const fresh = await modelItems(app);
        // Same length isn't same list: a provider can swap one model for another.
        const sig = (items: SelectItem<string>[]) => JSON.stringify(items.map((i) => [i.value, i.label, i.description, i.detail, i.group, i.disabled, i.keywords]));
        if (sig(fresh) === sig(d.list.items)) return;
        d.list.items = fresh;
        d.list.setQuery(d.list.query);
        app.renderLive();
    });
    const choice = (await app.requests.showDialog(d)) as string | undefined;
    // As the row picked showed it. Closed without picking: as cycled to, if the model it stays on takes it.
    const e = effortFor(choice ? listed(choice) : app.model, effort);
    const effortChanged = effort !== app.settings.effort && (e === effort || choice !== undefined) && e !== app.settings.effort;
    if (effortChanged) {
        app.settings.effort = e;
        updateSettings("user", app.cwd, (s) => (s.effort = e));
        app.print(["", `${theme.success("✔")} Effort set to ${bold(e ?? "model default")}`]);
    }
    if (!choice) return;
    if (choice.startsWith("login:")) return runCommand(app, `/login ${choice.slice(6)}`).then(() => undefined);
    if (choice === current) {
        if (!effortChanged) app.notice(`Kept ${app.model?.name ?? app.model?.id}`);
        return;
    }
    await app.setModel(choice, { persist: true });
}

export async function fastCommand(app: App, args: string) {
    const arg = args.trim().toLowerCase();
    if (arg && !["on", "off", "status"].includes(arg)) { app.notice("Usage: /fast [on|off|status]", "error"); return; }
    if (!app.model?.supportsFastMode && arg !== "off") { app.notice("Fast mode is not available for this model/backend. Refresh /model to check for updates.", "error"); return; }
    const current = Boolean(app.model?.supportsFastMode && (app.session.fastMode ?? app.settings.fastMode));
    if (arg === "status") { app.notice(`Fast mode ${current ? "on" : "off"}`); return; }
    if (app.busy) { app.notice("Change speed once this response is done, or interrupt it first.", "error"); return; }
    const enabled = arg === "on" ? true : arg === "off" ? false : !current;
    updateSettings("user", app.cwd, (s) => { s.fastMode = enabled; });
    app.settings.fastMode = enabled;
    app.session.setFastMode(enabled);
    app.notice(enabled ? "Fast mode on — faster service at higher usage/cost; reasoning effort unchanged." : "Fast mode off");
}

export async function effortCommand(app: App, args: string) {
    const set = (e: Effort | undefined) => {
        app.settings.effort = e;
        updateSettings("user", app.cwd, (s) => (s.effort = e));
        const levels = app.model?.effortLevels;
        const note = e && levels?.length && !levels.includes(e) ? theme.muted(` (${app.model!.id} doesn't support ${e}; the nearest level is used)`) : "";
        app.print(["", `${theme.success("✔")} Effort set to ${bold(e ?? "model default")}${note}`]);
    };
    if (args) {
        const a = args.trim().toLowerCase();
        if (["default", "auto", "none", "unset"].includes(a)) return set(undefined);
        if (a === "persistent" && !effortFor(app.model, a)) return app.notice(`${app.model?.name ?? app.model?.id ?? "This model"} doesn't have persistent effort.`, "error");
        if (isEffort(a)) return set(a);
        app.notice(`Effort must be one of ${effortsFor(app.model).join(", ")} or default.`, "error");
        return;
    }
    const desc: Record<Effort, string> = {
        low: "fastest and cheapest; little reasoning",
        medium: "balanced speed and depth",
        high: "thorough reasoning; good for most coding",
        xhigh: "extra reasoning for hard problems",
        max: "maximum reasoning; slowest and most expensive",
        persistent: "keeps at long tasks; higher usage",
    };
    type V = Effort | "default";
    const levels = app.model?.effortLevels;
    const v = (await app.requests.showDialog(
        new SelectDialog<V>({
            title: "Reasoning effort",
            header: [theme.muted(levels?.length ? `${app.model!.id} supports: ${levels.join(", ")}` : "Applies to models that support reasoning; others ignore it.")],
            items: [{ label: "Model default", value: "default" as V, description: "let the provider decide" }, ...effortsFor(app.model).map((e) => ({ label: e, value: e as V, description: desc[e], disabled: Boolean(levels?.length && !levels.includes(e)) }))],
            current: (x) => (x === "default" ? !app.settings.effort : x === app.settings.effort),
            numbers: true,
        }),
    )) as V | undefined;
    if (!v) return;
    set(v === "default" ? undefined : v);
}
