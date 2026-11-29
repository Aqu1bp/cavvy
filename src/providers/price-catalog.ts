// List prices for models the hand-kept tables don't have (anthropic-models.ts, openai-responses.ts), from the catalog
// scripts/update-prices.ts writes. A new model gets its price by running that script, not by editing a table.

import { PRICES } from "./price-catalog.data";
import type { ModelInfo } from "./types";

/** The vendor whose prices a provider's models are billed at: an API provider's own, or a CLI's maker's. */
const VENDOR: Record<string, string> = {
    anthropic: "anthropic", "claude-code": "anthropic",
    openai: "openai", codex: "openai",
    gemini: "google", vertex: "google", antigravity: "google",
    xai: "xai", grok: "xai",
    deepseek: "deepseek",
    mistral: "mistral",
};
/** A vendor prefix on an id ("google/gemini-…", OpenCode's and Vertex's ids) names the vendor itself. */
const PREFIX: Record<string, string> = { anthropic: "anthropic", openai: "openai", google: "google", "x-ai": "xai", xai: "xai", deepseek: "deepseek", mistralai: "mistral", mistral: "mistral" };

export type CatalogPrice = Required<Pick<ModelInfo, "pricing">> & Pick<ModelInfo, "pricingLong" | "longContextThreshold">;

const rates = (r: (number | null)[], at: number): NonNullable<ModelInfo["pricing"]> => ({ input: r[at]!, output: r[at + 1]!, ...(r[at + 2] !== null && r[at + 2] !== undefined ? { cacheRead: r[at + 2]! } : {}), ...(r[at + 3] !== null && r[at + 3] !== undefined ? { cacheWrite: r[at + 3]! } : {}) });

/**
 * A model's list price, or undefined when the catalog has none. `provider` is the provider's id without an
 * instance's name (backends/defs.ts baseCli). The id as listed, then without what a CLI adds to it: an effort
 * ("gemini-4-neon-high" is gemini-4-neon at that effort), then a dated snapshot's date.
 */
export function catalogPrice(provider: string, id: string): CatalogPrice | undefined {
    let name = id.toLowerCase().replace(/^models\//, "");
    let vendor = VENDOR[provider];
    const slash = name.indexOf("/");
    if (slash > 0 && PREFIX[name.slice(0, slash)]) {
        vendor = PREFIX[name.slice(0, slash)];
        name = name.slice(slash + 1);
    }
    const rows = vendor ? PRICES[vendor] : undefined;
    if (!rows) return undefined;
    const effortless = name.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
    const row = rows[name] ?? rows[effortless] ?? rows[effortless.replace(/-(20\d{6}|\d{4}-\d{2}-\d{2})$/, "")];
    if (!row) return undefined;
    return { pricing: rates(row, 0), ...(row.length > 4 ? { longContextThreshold: row[4]!, pricingLong: rates(row, 5) } : {}) };
}
