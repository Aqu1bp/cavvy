// Setting up what models come from: keys, agent CLIs turned on and signed in to, and what follows when one goes (defaults, sessions' models).
import { modelRef } from "../providers/types";
import { homedir } from "os";
import { clearModelSettings } from "../providers/model-refs";
import type { ModelSetting } from "../providers/model-refs";
import { checkAgentPlan, vendorOf } from "../backends/index";
import { forgetClient, clientFor, defaultModelFrom, type ProviderListing } from "../providers/models";
import { detectKeyProvider, validateKey } from "../auth/detect";
import { RpcError } from "../util/rpc-error";
import { maskKey, redact } from "../util/redact";
import { getKey, setKey } from "../auth/credentials";
import { listInstances } from "../providers/instances";
import { agentEnvInfo } from "../providers/agent-env";
import { installState } from "../servers/sync-install";
import { defaultAccount } from "../providers/accounts";
import { findCli } from "../backends/cli";
import { agentCli } from "../backends/defs";
import { allProviders, readVertexConfig, readAgentConfig, SEARCH_PROVIDERS, getProvider, saveAgentConfig } from "../providers/registry";
import type { ProviderInfo } from "./protocol";
import type { EngineOptions, EngineClient } from "./engine";
import type { ServerEvent } from "./protocol/events";
import type { GuiSettings } from "./protocol/app";
import type { Machines } from "./machines";
import type { PlanUsage } from "./plan-usage";
import type { Wire } from "../util/wire";
import type { CliSignIns } from "./cli-sign-ins";
import type { Runtime } from "./runtime";

/** What it needs of the engine. */
export interface ProviderKeysHost {
    broadcast(ev: ServerEvent): void;
    readonly cliSignIns: CliSignIns<EngineClient>;
    failed(msg: string, e?: unknown): void;
    guiSettings(cwd?: string): GuiSettings;
    readonly listings: ProviderListing[];
    readonly machines: Pick<Machines, "serverLinks">;
    readonly o: Pick<EngineOptions, "away" | "startCwd">;
    readonly plans: Pick<PlanUsage, "accountsList" | "limitsReported" | "noteStatus">;
    refreshListings(force?: boolean, ids?: string[]): Promise<ProviderListing[]>;
    reloadSettings(): void;
    readonly runtimes: Map<string, Runtime>;
    updateGuiSettings(patch: Wire<GuiSettings>): GuiSettings;
}

export class ProviderKeys {
    constructor(private readonly host: ProviderKeysHost) {}

    async providersList(): Promise<ProviderInfo[]> {
        const out: ProviderInfo[] = [];
        const signInHere = this.host.cliSignIns.providers();
        for (const p of allProviders()) {
            // A CLI's named instances are listed with it.
            if (p.instanceOf) continue;
            if (p.auth === "gcloud") {
                const v = readVertexConfig();
                out.push({ id: p.id, name: p.name, kind: p.kind, configured: Boolean(v), source: v ? "gcloud" : undefined, masked: v ? `${v.project} · ${v.location}` : undefined, requiresKey: false });
                continue;
            }
            if (p.auth === "cli") {
                // Only looks for the program; asking it whether it's signed in waits for "Use my plan".
                const def = agentCli(p.id)!;
                const cli = def.cli;
                const on = Boolean(readAgentConfig(p.id));
                const bin = findCli(p.id, cli);
                out.push({
                    id: p.id,
                    name: p.name,
                    kind: p.kind,
                    configured: on,
                    source: on ? "your plan" : undefined,
                    keyUrl: p.keyUrl,
                    requiresKey: false,
                    agentCli: {
                        accounts: await this.host.plans.accountsList(p.id),
                        defaultAccount: def.account ? defaultAccount(p.id) : "default",
                        installed: Boolean(bin),
                        ...(bin ? { path: bin } : {}),
                        signIn: cli.signIn,
                        ...(signInHere.has(p.id) ? { signInHere: true as const } : {}),
                        install: cli.install,
                        ...(cli.installCommand ? { installable: true } : {}),
                        // On a server whose sync installs it (servers/sync-install.ts).
                        ...installState(p.id),
                        plan: def.planLabel,
                        multiAccount: Boolean(def.account),
                        planLimits: def.caps.planLimits !== "none",
                        env: agentEnvInfo(p.id),
                        instances: listInstances(p.id),
                    },
                });
                continue;
            }
            if (!p.requiresKey) {
                out.push({ id: p.id, name: p.name, kind: p.kind, configured: true, source: "local", local: p.local, custom: p.custom, requiresKey: false });
                continue;
            }
            const k = await getKey(p.id);
            out.push({ id: p.id, name: p.name, kind: p.kind, configured: Boolean(k), source: k ? (k.source === "env" ? `$${k.envVar}` : k.source) : undefined, masked: k ? maskKey(k.value) : undefined, keyUrl: p.keyUrl, local: p.local, custom: p.custom, requiresKey: true });
        }
        for (const s of SEARCH_PROVIDERS) {
            const k = await getKey(s.id);
            out.push({ id: s.id, name: s.name, kind: "search", configured: Boolean(k), source: k ? (k.source === "env" ? `$${k.envVar}` : k.source) : undefined, masked: k ? maskKey(k.value) : undefined, keyUrl: s.keyUrl, search: true, requiresKey: true });
        }
        return out;
    }

    async addKey(providerId: string | undefined, key: string): Promise<{ provider: string; masked: string; warning?: string; model?: string }> {
        const value = key.trim();
        if (!value) throw new RpcError("Paste a key first.");
        if (/\s/.test(value)) throw new RpcError("That doesn't look like a single key.");
        let id = providerId?.toLowerCase();
        if (id && !getProvider(id) && !SEARCH_PROVIDERS.some((s) => s.id === id)) throw new RpcError(`Unknown provider "${id}"`);
        if (!id) {
            const guesses = detectKeyProvider(value);
            if (guesses.length !== 1) throw new RpcError(guesses.length ? `The key could belong to ${guesses.map((g) => g.name ?? g.id).join(" or ")}; pick the provider.` : "Couldn't tell which provider this key is for; pick the provider.", "ambiguous");
            id = guesses[0]!.id;
        }
        const def = getProvider(id);
        let warning: string | undefined;
        if (def) {
            const r = await validateKey(def, value);
            if (!r.ok && r.definitive) throw new RpcError(`${def.name} rejected the key (${redact(r.reason)}). Nothing was saved.`);
            if (!r.ok) warning = `Couldn't verify the key (${redact(r.reason)}); saved anyway.`;
        }
        await setKey(id, value);
        forgetClient(id);
        const eff = await getKey(id);
        if (eff?.source === "env") warning = `$${eff.envVar} is set and takes precedence over the saved key.`;
        await this.afterKeyChange(id);
        return { provider: id, masked: maskKey(value), warning, model: this.adoptDefaultModel(id) };
    }

    /**
     * `auth add claude-code|codex` for the GUI: the CLI says whether it's installed and signed in; nothing secret is saved.
     * Also what `cavvy host login` asks of a server once the CLI's own sign-in is done there.
     */
    async connectCli(providerId: string): Promise<{ description: string; warning?: string; model?: string }> {
        const def = getProvider(providerId);
        if (def?.auth !== "cli") throw new RpcError(`${providerId} isn't used through a CLI`);
        const { status: st, limits } = await checkAgentPlan(def.id);
        if (!st.installed) throw new RpcError(`${def.name} isn't installed. ${st.installHint}, sign in with \`${st.signIn}\`, then try again.`, "not_installed");
        if (st.problem) throw new RpcError(st.problem, "cli_failed");
        if (!st.signedIn) throw new RpcError(`${def.name} isn't signed in. Run \`${st.signIn}\` in a terminal (${vendorOf(def.id)}'s own sign-in), then try again.`, "not_signed_in");
        saveAgentConfig(def.id);
        forgetClient(def.id);
        // Its own models only (its named instances' with it): the others' are as they were, and take seconds each to list.
        await this.afterKeyChange(def.id, allProviders().filter((x) => x.id === def.id || x.instanceOf === def.id).map((x) => x.id));
        this.host.plans.noteStatus(def.id, "default", st);
        if (limits) this.host.plans.limitsReported(limits, false, true);
        return { description: st.description, warning: st.apiKey ? `${def.name} is signed in with an API key, so usage is billed to that key, not a subscription.` : undefined, model: this.adoptDefaultModel(def.id) };
    }

    /**
     * An agent CLI was signed in through a sign-in card: its accounts and models are looked at again, as when its
     * sign-in terminal closes. On a server, or where it's already in use, its default account is turned on too.
     */
    async cliSignedIn(providerId: string, accountId: string): Promise<void> {
        if (accountId === "default" && (this.host.o.away || readAgentConfig(providerId))) await this.connectCli(providerId).catch(() => undefined);
        await this.host.plans.accountsList(providerId, true).then(() => this.host.refreshListings(true)).then(() => this.host.broadcast({ type: "models.changed" })).catch(() => undefined);
    }

    /**
     * The user's saved models (default, small, reviewer) that `gone` matches go back to unset, as a provider is removed
     * or turned off: a new session then starts as with none set, not on something that can't run. The settings reset.
     */
    forgetModels(gone: (ref: { provider: string; id: string }) => boolean): ModelSetting[] {
        try {
            const reset = clearModelSettings(this.host.o.startCwd ?? homedir(), gone);
            if (reset.length) this.host.reloadSettings();
            return reset;
        } catch (e) {
            this.host.failed(`settings: couldn't reset models of a removed provider: ${(e as Error).message}`, e);
            return [];
        }
    }

    /** A key removed or a CLI turned off: unless it can still be used (a key from the environment), what named it is reset. */
    async providerRemoved(id: string): Promise<{ reset: ModelSetting[] }> {
        if (await clientFor(id).then(() => true, () => false)) return { reset: [] };
        const reset = this.forgetModels((r) => r.provider === id);
        for (const r of this.host.runtimes.values()) r.models.providerGone(id);
        if (reset.length) this.host.broadcast({ type: "models.changed" });
        return { reset };
    }

    /** As /login does: with no default model yet, the newly connected provider's best one becomes it. */
    private adoptDefaultModel(providerId: string): string | undefined {
        if (this.host.guiSettings(this.host.o.startCwd).model) return undefined;
        const listing = this.host.listings.find((l) => l.provider.id === providerId);
        const pick = defaultModelFrom(listing ? [listing] : []);
        if (!pick) return undefined;
        this.host.updateGuiSettings({ model: modelRef(pick) });
        return modelRef(pick);
    }

    async afterKeyChange(id: string, list?: string[]) {
        // A key can change who reviews: forget verdicts now, not after the listings (which can be slow).
        for (const r of this.host.runtimes.values()) r.classifier.clearCache();
        await this.host.refreshListings(!list, list);
        await Promise.all([...this.host.runtimes.values()].map((r) => r.models.keyChanged(id).catch(() => undefined)));
        // Keychain API key changes don't touch a watched file, so notify connected servers directly.
        this.host.machines.serverLinks?.resyncAll();
    }
}
