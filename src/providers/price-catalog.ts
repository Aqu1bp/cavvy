// List prices for models the hand-kept tables don't have (anthropic-models.ts, openai-responses.ts), from the catalog
// scripts/update-prices.ts writes. A new model gets its price by running that script, not by editing a table.

import { PRICES } from "./price-catalog.data";
import type { ModelInfo } from "./types";

/** The vendor whose prices a provider's models are billed at when the model's name doesn't say: an API provider's own, or a CLI's maker's. */
const VENDOR: Record<string, string | undefined> = {
    anthropic: "anthropic", "claude-code": "anthropic",
    openai: "openai", codex: "openai",
    gemini: "google", vertex: "google", antigravity: "google",
    xai: "xai", grok: "xai",
    deepseek: "deepseek",
    mistral: "mistral",
    // Serves several makers' models, each under a prefix or its own name.
    opencode: undefined,
};
/** A vendor prefix on an id ("google/gemini-…", OpenCode's and Vertex's ids) names the vendor itself. */
const PREFIX: Record<string, string> = { anthropic: "anthropic", openai: "openai", google: "google", "x-ai": "xai", xai: "xai", deepseek: "deepseek", mistralai: "mistral", mistral: "mistral" };
/** The CLIs that serve several makers' models: theirs are told apart by name. An API provider's are all its own, whatever they're called. */
const SEVERAL = new Set(["antigravity", "opencode"]);
/** A model's maker from its name, for those. */
const MAKER: [RegExp, string][] = [[/^claude-/, "anthropic"], [/^(gpt-|o\d)/, "openai"], [/^gemini-/, "google"], [/^grok-/, "xai"], [/^deepseek-/, "deepseek"]];

export type CatalogPrice = Required<Pick<ModelInfo, "pricing">> & Pick<ModelInfo, "pricingLong" | "longContextThreshold">;
type Rows = Record<string, Record<string, (number | null)[]>>;

const rates = (r: (number | null)[], at: number): NonNullable<ModelInfo["pricing"]> => ({ input: r[at]!, output: r[at + 1]!, ...(r[at + 2] !== null && r[at + 2] !== undefined ? { cacheRead: r[at + 2]! } : {}), ...(r[at + 3] !== null && r[at + 3] !== undefined ? { cacheWrite: r[at + 3]! } : {}) });

/**
 * A model's list price, or undefined when the catalog has none. `provider` is the provider's id without an
 * instance's name (backends/defs.ts baseCli): one of the first-party APIs or the CLIs, never a gateway or a local
 * server (theirs aren't the makers' prices). The maker is the id's vendor prefix, else the provider's own; for a CLI
 * that serves several makers' models, what the model's name says. The id as listed, then without what a CLI adds to it: an effort ("gemini-4-neon-high"
 * is gemini-4-neon at that effort), then a dated snapshot's date. `prices`: the catalog (a test's own).
 */
export function catalogPrice(provider: string, id: string, prices: Rows = PRICES): CatalogPrice | undefined {
    if (!(provider in VENDOR)) return undefined;
    let name = id.toLowerCase().replace(/^models\//, "");
    let vendor: string | undefined;
    const slash = name.indexOf("/");
    if (slash > 0) {
        // A prefix that isn't a vendor is the CLI's own ("opencode/claude-…"): the name after it says whose.
        vendor = PREFIX[name.slice(0, slash)];
        name = name.slice(slash + 1);
    }
    vendor ??= (SEVERAL.has(provider) ? MAKER.find(([re]) => re.test(name))?.[1] : undefined) ?? VENDOR[provider];
    const rows = vendor ? prices[vendor] : undefined;
    if (!rows) return undefined;
    const effortless = name.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
    const row = rows[name] ?? rows[effortless] ?? rows[effortless.replace(/-(20\d{6}|\d{4}-\d{2}-\d{2})$/, "")];
    if (!row) return undefined;
    return { pricing: rates(row, 0), ...(row.length > 4 ? { longContextThreshold: row[4]!, pricingLong: rates(row, 5) } : {}) };
}
