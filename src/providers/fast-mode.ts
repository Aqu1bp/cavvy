// Which first-party API models have fast mode, and its price: models.dev's list, by way of the price catalog
// (price-catalog.ts), checked against the makers' fast-mode and pricing docs (2026-12-23). CLI capabilities come from
// their live catalogs instead.
import { catalogFast } from "./price-catalog";
import type { ModelInfo } from "./types";

type Price = NonNullable<ModelInfo["pricing"]>;
/** OpenAI's older models whose fast price that list doesn't have (OpenAI's docs, 2026-10-16). */
const OPENAI_FAST: Record<string, Price> = {
    "gpt-5": { input: 2.5, output: 20, cacheRead: 0.25 },
    "gpt-5-mini": { input: 0.45, output: 3.6, cacheRead: 0.045 },
    "gpt-4.1-nano": { input: 0.2, output: 0.8, cacheRead: 0.05 },
    "gpt-4o-2024-05-13": { input: 8.75, output: 26.25 },
    "o3": { input: 3.5, output: 14, cacheRead: 0.875 },
    "o4-mini": { input: 2, output: 8, cacheRead: 0.5 },
};

const times = (p: Price, by: number, output: number): Price => ({ input: p.input * by, output: p.output * output, ...(p.cacheRead !== undefined ? { cacheRead: p.cacheRead * by } : {}), ...(p.cacheWrite !== undefined ? { cacheWrite: p.cacheWrite * by } : {}) });

/** A model's fast prices as of `at`, whether or not its maker's API still offers fast mode for it: for a turn that ran fast. */
export function fastPrices(provider: string, id: string, at = Date.now()): (Pick<ModelInfo, "fastPricing" | "fastPricingLong"> & { offered: boolean; estimated: boolean }) | undefined {
    const listed = catalogFast(provider, id, at);
    const alias = id.replace(/-\d{4}-\d{2}-\d{2}$/, "");
    const older = provider === "openai" || provider === "codex" ? OPENAI_FAST : {};
    // A snapshot with a price of its own isn't priced as the model's other ones.
    const own = id !== alias ? older[id] : undefined;
    const fastPricing = own ?? listed?.pricing ?? older[alias];
    if (!fastPricing) return undefined;
    // Past 272K tokens of prompt: input and cache twice, output one and a half times.
    const long = /^gpt-(6|5\.6)/.test(alias) ? { fastPricingLong: times(fastPricing, 2, 1.5) } : {};
    return { fastPricing, ...long, offered: listed ? listed.offered : true, estimated: !own && Boolean(listed?.estimated) };
}

export function apiFastModeInfo(provider: string, id: string, baseUrl: string): Pick<ModelInfo, "supportsFastMode" | "fastPricing" | "fastPricingLong"> {
    let host: string;
    try { host = new URL(baseUrl).hostname; } catch { return {}; }
    if (!(provider === "openai" && host === "api.openai.com") && !(provider === "anthropic" && host === "api.anthropic.com")) return {};
    const f = fastPrices(provider, id);
    if (!f) return {};
    const { offered, estimated: _, ...prices } = f;
    return { ...(offered ? { supportsFastMode: true } : {}), ...prices };
}
