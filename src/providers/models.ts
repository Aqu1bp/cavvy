// Provider clients and the combined model catalog behind /model.
//
// Every configured provider is queried in parallel; results are cached in
// ~/.cavvy/cache/models.json (no keys, only a short fingerprint so a new key
// invalidates the cache). Local servers are always probed live with a short
// timeout because they come and go.

import { createHash } from "crypto";
import { existsSync } from "fs";
import { AnthropicProvider } from "./anthropic";
import { OpenAICompatProvider, compatModelInfo } from "./openai-compat";
import { apiFastModeInfo } from "./fast-mode";
import { OpenAIResponsesProvider, responsesModelInfo } from "./openai-responses";
import { refreshLivePrices } from "./live-prices";
import { catalogPrice, notListed } from "./price-catalog";
import { PRICES_UPDATED } from "./price-catalog.data";
import { allProviders, getProvider, providerLabel, readAgentConfig, readVertexConfig, resolveBaseUrl, type ProviderDef } from "./registry";
import { VertexProvider, forgetTokens } from "./vertex";
import { anthropicPricing, anthropicTraits, ANTHROPIC_BUDGET_EFFORTS } from "./anthropic-models";
import { ProviderError, parseModelRef, type ModelInfo, type ProviderClient } from "./types";
import { getKey } from "../auth/credentials";
import { createBackend } from "../backends/index";
import { agentCli, baseCli } from "../backends/defs";
import { backendModel, isAgentBackend } from "../backends/types";
import { acpModelTraits } from "../backends/acp/agents";
import { readJson, writeJson, type EffortDepth } from "../config/settings";
import { ensureDir, paths } from "../config/paths";
import { dirname } from "path";
import { account, defaultAccount } from "./accounts";
import { agentEnvFingerprint, loadAgentSecrets } from "./agent-env";

export function createClient(def: ProviderDef, key: string | undefined): ProviderClient {
    switch (def.kind) {
        case "anthropic":
            return new AnthropicProvider(def, key ?? "");
        case "responses":
            return new OpenAIResponsesProvider(def, key);
        case "agent":
            return createBackend(def);
        default:
            return new OpenAICompatProvider(def, key);
    }
}

const clients = new Map<string, { fp: string; client: ProviderClient }>();

/**
 * What identifies a provider's credential, without the credential: a key's
 * short hash, or the gcloud setup. Undefined when it has none.
 */
async function credentialFingerprint(def: ProviderDef): Promise<{ fp: string; key?: string } | undefined> {
    if (def.auth === "gcloud") {
        const cfg = readVertexConfig();
        return cfg ? { fp: `${cfg.account}|${cfg.project}|${cfg.location}` } : undefined;
    }
    if (def.auth === "cli") {
        // Turned on with /login; the CLI keeps its own sign-in.
        const cfg = readAgentConfig(def.id);
        // An agent without accounts (ACP) has only its default sign-in.
        const selected = cfg && agentCli(def.id)?.account ? account(def.id, defaultAccount(def.id)) : undefined;
        // Its variables by a hash: this is stored with its models.
        return cfg ? { fp: `cli|${cfg.path ?? ""}|${(cfg.args ?? []).join("\0")}|${selected?.id ?? "default"}|${selected?.folder ?? ""}${envPart(def.id)}` } : undefined;
    }
    const key = def.requiresKey ? await getKey(def.id) : undefined;
    if (def.requiresKey && !key) return undefined;
    return { fp: fingerprint(key?.value) + "|" + (def.kind === "openai" ? providerConfiguration(def) : def.baseUrl), key: key?.value };
}

/** A CLI's variables in its fingerprint, by a hash; nothing when it has none, so a listing cached before them still counts. */
function envPart(provider: string): string {
    const fp = agentEnvFingerprint(provider);
    return fp ? `|env:${fp}` : "";
}

function providerConfiguration(def: ProviderDef): string {
    return JSON.stringify([resolveBaseUrl(def), def.deepseekCompat, def.modelEffortLevels]);
}

/** A client for a provider, with its stored key. Throws if a key is required but missing. */
export async function clientFor(providerId: string): Promise<ProviderClient> {
    const def = getProvider(providerId);
    if (!def && baseCli(providerId) !== providerId && agentCli(providerId)) throw new ProviderError(`${providerLabel(providerId)} was removed. Pick another model.`, 404);
    if (!def) throw new ProviderError(`Unknown provider "${providerId}". Run /providers to see the list.`);
    const cred = await credentialFingerprint(def);
    // A secret variable saved by another Cavvy since this one read them.
    if (cred && def.auth === "cli") await loadAgentSecrets(def.id);
    if (!cred) throw new ProviderError(def.auth === "gcloud" ? `${def.name} isn't set up. Run /login vertex.` : def.auth === "cli" ? `${def.name} isn't turned on. Run /login ${def.id}.` : `No API key for ${def.name}. Run /login to add one.`, 401);
    const hit = clients.get(providerId);
    if (hit && hit.fp === cred.fp) return hit.client;
    const cfg = def.auth === "gcloud" ? readVertexConfig() : undefined;
    const client = cfg ? new VertexProvider(def, cfg) : createClient(def, cred.key);
    clients.set(providerId, { fp: cred.fp, client });
    return client;
}

export function forgetClient(providerId: string) {
    clients.delete(providerId);
    if (getProvider(providerId)?.auth === "gcloud") forgetTokens();
    const c = readCache();
    if (c.providers[providerId]) {
        delete c.providers[providerId];
        writeCache(c);
    }
}

function fingerprint(key: string | undefined): string {
    if (!key) return "none";
    return createHash("sha256").update(key).digest("hex").slice(0, 10);
}

// ---------------------------------------------------------------------------
// Cache

const CACHE_VERSION = 3;
const TTL_MS = 12 * 60 * 60 * 1000;

interface CacheEntry {
    fetchedAt: number;
    fp: string;
    models: ModelInfo[];
    configuration?: string;
}

interface CacheFile {
    version: number;
    providers: Record<string, CacheEntry>;
}

function readCache(): CacheFile {
    const c = readJson<CacheFile>(paths.modelCache());
    if (!c || c.version !== CACHE_VERSION || typeof c.providers !== "object") return { version: CACHE_VERSION, providers: {} };
    // Chat Completions capabilities depend on dialect/model configuration. Also
    // refresh old listings made before these capabilities were discovered.
    for (const def of allProviders()) {
        if (def.kind === "openai" && c.providers[def.id]?.configuration !== providerConfiguration(def)) delete c.providers[def.id];
    }
    // Antigravity's listings from before each model said whether it reads PDFs (only its Gemini models do).
    for (const m of c.providers.antigravity?.models ?? []) if (m.supportsPdf === undefined) Object.assign(m, acpModelTraits("antigravity", m.id));
    // Anthropic prices come from our catalog, not the API's cached metadata.
    for (const [provider, entry] of Object.entries(c.providers)) {
        if (getProvider(provider)?.kind !== "anthropic") continue;
        for (const model of entry.models) {
            const known = anthropicPricing(model.id);
            if (!known) continue;
            const t = anthropicTraits(model.id);
            Object.assign(model, { pricing: t.pricing, pricingLong: t.pricingLong, longContextThreshold: t.longContextThreshold, pricingEstimated: known.estimated || undefined });
        }
    }
    // Older Anthropic cache entries stored only native API effort levels.
    // Upgrade those controls without discarding other providers' cached models.
    for (const [provider, entry] of Object.entries(c.providers)) {
        if (getProvider(provider)?.kind !== "anthropic") continue;
        for (const model of entry.models) {
            const t = anthropicTraits(model.id);
            model.nativeEffortLevels ??= (model.effortLevels as EffortDepth[] | undefined) ?? t.effort;
            // Before budget support was explicit, unknown ids were marked true.
            // Never promote that guess into a thinking control, even if a newer
            // table now recognizes the id as adaptive.
            if (!t.budget && model.budgetThinking && !(model.adaptiveThinking ?? t.adaptive)) {
                model.effortLevels = model.nativeEffortLevels;
                model.supportsReasoning = false;
            }
            model.budgetThinking = !!t.budget && model.budgetThinking !== false;
            if ((model.adaptiveThinking ?? t.adaptive) || !model.budgetThinking) continue;
            model.effortLevels = ANTHROPIC_BUDGET_EFFORTS;
            model.supportsReasoning = true;
        }
    }
    return c;
}

function writeCache(c: CacheFile) {
    try {
        ensureDir(dirname(paths.modelCache()));
        writeJson(paths.modelCache(), c, 0o600);
    } catch {
        // cache is best-effort
    }
}

// ---------------------------------------------------------------------------
// Combined listing

export interface ProviderListing {
    provider: ProviderDef;
    models: ModelInfo[];
    status: "ok" | "cached" | "error" | "offline" | "no-key";
    error?: string;
    fetchedAt?: number;
}

export interface ListOptions {
    refresh?: boolean;
    /** Ask these providers again even when their lists are fresh (the others as `refresh` says). */
    refreshIds?: string[];
    signal?: AbortSignal;
    /** Include providers without a key (as "no-key" rows) for onboarding UIs. */
    includeUnconfigured?: boolean;
    onProvider?: (l: ProviderListing) => void;
    /** Only what's cached, of any age, without asking any provider; those with nothing cached for their credential are left out. */
    cachedOnly?: boolean;
}

export async function listAllModels(opts: ListOptions = {}): Promise<ProviderListing[]> {
    const cache = readCache();
    let dirty = false;
    /** Named instances not listed yet: they show their CLI's list until they are. */
    const derived = new Set<ProviderListing>();
    const results = await Promise.all(
        allProviders().map(async (def): Promise<ProviderListing | undefined> => {
            const cached = cache.providers[def.id];
            const refresh = opts.refresh || Boolean(opts.refreshIds?.includes(def.id));
            let fp: string | undefined;
            try {
                const cred = await credentialFingerprint(def);
                if (!cred) {
                    return opts.includeUnconfigured ? { provider: def, models: [], status: "no-key" } : undefined;
                }
                fp = cred.fp;
                // A named instance is listed only when asked to (instances.ts): its list as last listed, of any age, or its CLI's.
                if (def.instanceOf && !refresh) {
                    if (cached && cached.fp === fp) {
                        const l: ProviderListing = { provider: def, models: cached.models, status: "cached", fetchedAt: cached.fetchedAt };
                        if (!opts.cachedOnly) opts.onProvider?.(l);
                        return l;
                    }
                    const l: ProviderListing = { provider: def, models: [], status: "cached" };
                    derived.add(l);
                    return l;
                }
                if (opts.cachedOnly) return cached && cached.fp === fp && !def.local ? { provider: def, models: cached.models, status: "cached", fetchedAt: cached.fetchedAt } : undefined;
                if (!def.local && !refresh && cached && cached.fp === fp && Date.now() - cached.fetchedAt < TTL_MS) {
                    const l: ProviderListing = { provider: def, models: cached.models, status: "cached", fetchedAt: cached.fetchedAt };
                    opts.onProvider?.(l);
                    return l;
                }
                const listed = await shared(`${def.id}\0${fp}`, () => clientFor(def.id).then((client) => client.listModels(AbortSignal.timeout(def.local ? 1500 : 20_000))), opts.signal);
                const models = def.sorted ? listed : sortModels(listed);
                const fetchedAt = Date.now();
                if (!def.local) {
                    cache.providers[def.id] = { fetchedAt, fp, models, configuration: providerConfiguration(def) };
                    dirty = true;
                }
                const l: ProviderListing = { provider: def, models, status: "ok", fetchedAt };
                opts.onProvider?.(l);
                return l;
            } catch (e) {
                if (def.local) {
                    // A local server that isn't running isn't an error worth shouting about.
                    return opts.includeUnconfigured ? { provider: def, models: [], status: "offline" } : undefined;
                }
                const msg = (e as Error).message;
                // Serve stale cache rather than nothing.
                if (fp !== undefined && cached && cached.fp === fp) {
                    const l: ProviderListing = { provider: def, models: cached.models, status: "cached", error: msg, fetchedAt: cached.fetchedAt };
                    opts.onProvider?.(l);
                    return l;
                }
                const l: ProviderListing = { provider: def, models: [], status: "error", error: msg };
                opts.onProvider?.(l);
                return l;
            }
        }),
    );
    for (const l of derived) {
        const base = results.find((x) => x?.provider.id === l.provider.instanceOf);
        l.models = (base?.models ?? []).map((m) => ({ ...m, provider: l.provider.id }));
        if (base?.status === "error" || base?.status === "no-key") Object.assign(l, { status: base.status, error: base.error });
        else l.fetchedAt = base?.fetchedAt;
        opts.onProvider?.(l);
    }
    const listings = results.filter((x): x is ProviderListing => Boolean(x)).map(withOwnModels);
    enrichPricing(listings);
    if (!opts.cachedOnly) learnPrices(listings);
    if (dirty) writeCache(cache);
    return listings;
}

/** An agent CLI's own model ids (AgentCliConfig.models) after those it lists: not cached, so a change shows at once. */
function withOwnModels(l: ProviderListing): ProviderListing {
    const own = l.provider.kind === "agent" ? readAgentConfig(l.provider.id)?.models : undefined;
    if (!own?.length) return l;
    const have = new Set(l.models.map((m) => m.id));
    const added = own.filter((id) => !have.has(id)).map((id) => backendModel(l.provider.id, id, id));
    return added.length ? { ...l, models: [...l.models, ...added], ...(l.status === "error" && !l.models.length ? { status: "cached" as const } : {}) } : l;
}

/**
 * Lists asked for while one for the same provider and credential is under way: that one, not another. A Claude Code
 * or Codex list is a CLI process of its own; a window and the server asking at once as it starts made two. Each caller
 * stops waiting when its own signal is aborted; the list goes on for the others, to its own time limit.
 */
const listing = new Map<string, Promise<ModelInfo[]>>();
function shared(key: string, list: () => Promise<ModelInfo[]>, signal?: AbortSignal): Promise<ModelInfo[]> {
    let p = listing.get(key);
    if (!p) {
        p = list().finally(() => listing.delete(key));
        listing.set(key, p);
    }
    if (!signal) return p;
    signal.throwIfAborted();
    return Promise.race([p, new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }))]);
}

/** Newest first, then by name. */
function sortModels(models: ModelInfo[]): ModelInfo[] {
    return [...models].sort((a, b) => (b.created ?? 0) - (a.created ?? 0) || a.id.localeCompare(b.id));
}

// First-party providers whose models OpenRouter also lists under a vendor
// prefix. When the user has OpenRouter configured we borrow its pricing for
// models whose own API doesn't report prices. Marked as estimates in the UI.
// Vertex ids already carry the vendor (google/gemini-…).
const OPENROUTER_VENDOR: Record<string, string> = {
    openai: "openai/",
    gemini: "google/",
    vertex: "",
    deepseek: "deepseek/",
    xai: "x-ai/",
    mistral: "mistralai/",
};

function normId(id: string): string {
    return id.toLowerCase().replace(/^models\//, "").replace(/[.:_]/g, "-");
}

function enrichPricing(listings: ProviderListing[]) {
    // Vertex's catalog has no token limits; the same models listed by the Gemini API do.
    const gemini = new Map((listings.find((l) => l.provider.id === "gemini")?.models ?? []).map((m) => [m.id, m]));
    for (const m of listings.find((l) => l.provider.id === "vertex")?.models ?? []) {
        const g = gemini.get(m.id.replace(/^google\//, ""));
        m.contextWindow ??= g?.contextWindow;
        m.maxOutput ??= g?.maxOutput;
    }
    const or = listings.find((l) => l.provider.id === "openrouter");
    const byId = new Map<string, ModelInfo>();
    for (const m of or?.models ?? []) byId.set(normId(m.id), m);
    for (const l of listings) {
        const vendor = OPENROUTER_VENDOR[l.provider.id];
        if (vendor === undefined) continue;
        for (const m of l.models) {
            const match = byId.get(normId(`${vendor}${m.id}`));
            if (!match?.pricing) continue;
            m.contextWindow ??= match.contextWindow;
            // Not over a price of its own or one a person has read; over a guess.
            if (m.pricing && !m.pricingEstimated) continue;
            const listed = catalogPrice(l.provider.id, m.id);
            if (listed && !listed.pricingEstimated) continue;
            m.pricing = match.pricing;
            m.pricingEstimated = true;
            // The guess's long-prompt rates go with it.
            m.pricingLong = m.longContextThreshold = undefined;
        }
    }
    // The catalog's price, on a copy. The listing's own models are what's cached, and a price kept there would outlive
    // the catalog it came from.
    for (const l of listings) if (FIRST_PARTY.has(l.provider.id)) l.models = l.models.map(withCatalogPrice);
}

const FIRST_PARTY = new Set(["anthropic", ...Object.keys(OPENROUTER_VENDOR)]);
/** Its own API gives its prices, which is better than any list. */
const LISTS_PRICES = new Set(["xai"]);

/**
 * A first-party API provider's model with the catalog's price (price-catalog.ts) and fast mode, over what was saved
 * with its listing (which may be older). models.dev's price replaces only a guess; its family's is used where there's
 * no other. A copy, never saved.
 */
function withCatalogPrice<M extends ModelInfo | undefined>(m: M): M {
    if (!m || !FIRST_PARTY.has(m.provider)) return m;
    const { supportsFastMode: _s, fastPricing: _f, fastPricingLong: _g, ...now } = m;
    const def = getProvider(m.provider);
    if (def) Object.assign(now, apiFastModeInfo(def.id, m.id, resolveBaseUrl(def)));
    const listed = m.pricing && !m.pricingEstimated && LISTS_PRICES.has(m.provider) ? undefined : catalogPrice(m.provider, m.id);
    if (!listed || (listed.pricingEstimated && m.pricing && (!m.pricingEstimated || notListed(m.provider, m.id)))) return now as M;
    const { pricing: _, pricingLong: _l, longContextThreshold: _t, pricingEstimated: _e, ...rest } = now;
    return { ...rest, ...listed } as M;
}

/** A listed model released since the catalog was written (or whose listing doesn't say when) has a price only models.dev can say: asked in the background, for the next look. */
function learnPrices(listings: ProviderListing[]) {
    const since = Date.parse(PRICES_UPDATED);
    if (listings.some((l) => FIRST_PARTY.has(l.provider.id) && l.models.some((m) => (m.created ?? since) >= since && notListed(m.provider, m.id)))) void refreshLivePrices();
}

// ---------------------------------------------------------------------------
// Resolving a model reference

/** Find a model's info from the cache, falling back to static knowledge. */
export function resolveModelInfo(ref: string): ModelInfo | undefined {
    return withCatalogPrice(listedModelInfo(ref));
}

/** What the provider's listing (as cached) or our tables say of a model. */
function listedModelInfo(ref: string): ModelInfo | undefined {
    const parsed = parseModelRef(ref);
    if (!parsed) return undefined;
    const def = getProvider(parsed.provider);
    if (!def) return undefined;
    const cache = readCache();
    const cached = cache.providers[parsed.provider]?.models.find((m) => m.id === parsed.id);
    if (cached) return cached;
    // A named instance not listed yet: its CLI's model.
    const fromBase = def.instanceOf ? cache.providers[def.instanceOf]?.models.find((m) => m.id === parsed.id) : undefined;
    if (fromBase) return { ...fromBase, provider: def.id };
    if (def.kind === "agent") return backendModel(def.id, parsed.id, undefined, acpModelTraits(def.id, parsed.id));
    if (def.kind === "responses") return responsesModelInfo(def.id, parsed.id, resolveBaseUrl(def));
    if (def.kind === "anthropic") {
        const t = anthropicTraits(parsed.id);
        return {
            provider: def.id,
            id: parsed.id,
            contextWindow: t.contextWindow,
            maxOutput: t.maxOutput,
            pricing: t.pricing,
            pricingLong: t.pricingLong,
            longContextThreshold: t.longContextThreshold,
            ...(anthropicPricing(parsed.id)?.estimated ? { pricingEstimated: true } : {}),
            ...apiFastModeInfo(def.id, parsed.id, resolveBaseUrl(def)),
            supportsTools: true,
            supportsImages: true,
            supportsReasoning: t.adaptive || !!t.budget,
            adaptiveThinking: t.adaptive,
            budgetThinking: !!t.budget,
            effortLevels: t.budget ? ANTHROPIC_BUDGET_EFFORTS : t.effort,
            nativeEffortLevels: t.effort,
        };
    }
    return compatModelInfo(def, parsed.id);
}

/** Look up a model live if it isn't cached (used when switching to a model typed by hand). */
export async function lookupModel(ref: string, signal?: AbortSignal): Promise<ModelInfo | undefined> {
    const parsed = parseModelRef(ref);
    if (!parsed) return undefined;
    const cached = readCache().providers[parsed.provider]?.models.find((m) => m.id === parsed.id);
    if (cached) return withCatalogPrice(cached);
    try {
        const client = await clientFor(parsed.provider);
        const models = await client.listModels(signal);
        return withCatalogPrice(models.find((m) => m.id === parsed.id));
    } catch {
        return undefined;
    }
}

/** Suggested defaults, in order of preference, per provider. */
const PREFERRED: Record<string, RegExp[]> = {
    anthropic: [/^claude-opus-5-6$/, /^claude-sonnet-5-6$/, /^claude-opus/, /^claude-sonnet/],
    openai: [/^gpt-6\.1-sol$/, /^gpt-6-sol$/, /^gpt-6-astra$/, /^gpt-\d/],
    gemini: [/pro-latest$/, /-pro$/, /pro/, /flash/],
    // Listed newest first: the newest released model that isn't a lite one.
    vertex: [/^google\/gemini-(?!.*(lite|preview))/, /^google\/gemini-/],
    openrouter: [/^anthropic\/claude-opus-5\.5$/, /^anthropic\/claude-sonnet-5\.5$/, /^anthropic\//, /^openai\//],
    deepseek: [/v4-pro/, /flash/, /chat/],
    xai: [/^grok-\d/],
    mistral: [/devstral/, /large/],
    groq: [/kimi|qwen|llama-3\.3/],
    // The CLI's own default (its listing comes in its order, default first).
    "claude-code": [/^default$/, /^opus$/],
};

const SMALL: Record<string, RegExp[]> = {
    anthropic: [/^claude-haiku-5-5$/, /^claude-haiku/],
    openai: [/^gpt-6-luna$/, /luna/, /mini/],
    gemini: [/flash-lite/, /flash/],
    // The auto-mode reviewer: flash-lite let through actions that should have asked; 3.5 Flash didn't, and answers in a second or two.
    vertex: [/^google\/gemini-3\.5-flash$/, /^google\/gemini-[\d.]+-flash$/, /^google\/gemini-[\d.]+-flash-lite$/],
    openrouter: [/^anthropic\/claude-haiku/, /mini/, /flash/],
    deepseek: [/flash/, /chat/],
    xai: [/mini|fast/],
    mistral: [/small/],
    groq: [/instant|8b/],
    // The CLIs answer one-offs (titles, summaries) on their own sign-in: a light model spends little of the plan.
    "claude-code": [/^haiku$/, /haiku/],
    codex: [/^gpt-6-luna$/, /luna/, /mini/],
};

function pick(models: ModelInfo[], prefs: RegExp[] | undefined): ModelInfo | undefined {
    for (const re of prefs ?? []) {
        const m = models.find((x) => re.test(x.id));
        if (m) return m;
    }
    return models[0];
}

/** Choose a default model when none is configured: first configured provider, best model. */
export function defaultModelFrom(listings: ProviderListing[]): ModelInfo | undefined {
    const order = ["anthropic", "openai", "openrouter", "gemini", "vertex", "xai", "deepseek", "mistral", "groq"];
    const usable = listings.filter((l) => l.models.length);
    usable.sort((a, b) => idx(order, a.provider.id) - idx(order, b.provider.id));
    for (const l of usable) {
        const m = pick(l.models, PREFERRED[l.provider.id] ?? agentCli(l.provider.id)?.preferredModels);
        if (m) return m;
    }
    return undefined;
}

/** The auto-mode reviewer when none is set and there's an Anthropic key. */
export const DEFAULT_REVIEW_MODEL = "anthropic:claude-sonnet-5-5";

/**
 * Who reviews auto-mode actions: the reviewModel setting, else Claude Sonnet
 * 5.5 when there's an Anthropic key. Undefined: the session's own model does.
 * Never Claude Code or Codex, which review with their own auto modes. A reviewer
 * the user chose that can't be used throws, so its actions go to the user
 * rather than quietly to another model.
 */
export async function reviewTarget(setting: string | undefined): Promise<{ client: ProviderClient; model: ModelInfo } | undefined> {
    const ref = setting || ((await getKey("anthropic")) ? DEFAULT_REVIEW_MODEL : undefined);
    if (!ref) return undefined;
    try {
        const p = parseModelRef(ref);
        const model = resolveModelInfo(ref);
        if (!p || !model) throw new ProviderError(`"${ref}" isn't a model ("provider:model")`);
        const client = await clientFor(p.provider);
        if (isAgentBackend(client)) throw new ProviderError(`${getProvider(p.provider)?.name ?? p.provider} can't review actions; pick an API model`);
        return { client, model };
    } catch (e) {
        if (setting) {
            const p = parseModelRef(setting);
            const named = p ? `${resolveModelInfo(setting)?.name ?? p.id} on ${providerLabel(p.provider)}` : setting;
            throw new ProviderError(`the reviewer you chose (${named}) can't be used: ${(e as Error).message}`);
        }
        return undefined;
    }
}

/** A cheap model on the same provider, for titles and summaries. */
export function smallModelFor(provider: string, listings?: ProviderListing[]): ModelInfo | undefined {
    if (provider === "anthropic") {
        const cached = listings?.find((l) => l.provider.id === "anthropic")?.models;
        return (cached && pick(cached, SMALL.anthropic)) ?? resolveModelInfo("anthropic:claude-haiku-5-5");
    }
    const models = listings?.find((l) => l.provider.id === provider)?.models ?? readCache().providers[provider]?.models ?? [];
    const prefs = SMALL[provider] ?? SMALL[baseCli(provider)];
    if (!prefs) return undefined;
    for (const re of prefs) {
        const m = models.find((x) => re.test(x.id));
        if (m) return withCatalogPrice(m);
    }
    return undefined;
}

function idx(order: string[], id: string): number {
    const i = order.indexOf(id);
    return i < 0 ? order.length : i;
}

export function cachedListings(): ProviderListing[] {
    const c = readCache();
    const out: ProviderListing[] = [];
    for (const def of allProviders()) {
        const e = c.providers[def.id];
        // With the catalog's prices, as every way of reading a model has them (withCatalogPrice): only the providers it prices are copied.
        if (e) out.push({ provider: def, models: FIRST_PARTY.has(def.id) ? e.models.map(withCatalogPrice) : e.models, status: "cached", fetchedAt: e.fetchedAt });
    }
    return out;
}

export function modelCacheExists(): boolean {
    return existsSync(paths.modelCache());
}
