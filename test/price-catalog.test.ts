// The generated price catalog (src/providers/price-catalog.ts, scripts/update-prices.ts): which model an id is
// priced as, and what the generator keeps from a price list.
import { expect, test } from "bun:test";
import { catalogPrice } from "../src/providers/price-catalog";
import { PRICES } from "../src/providers/price-catalog.data";
import { render, toCatalog } from "../scripts/update-prices";
import { costOf } from "../src/providers/pricing";

test("a CLI's model is priced as its maker's, under the id the CLI gives it", () => {
    // Codex's are OpenAI's.
    expect(catalogPrice("codex", "gpt-6.1-terra")).toEqual({ pricing: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 }, longContextThreshold: 272_000, pricingLong: { input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 } });
    // Antigravity names a model with its effort: the model's own price.
    expect(catalogPrice("antigravity", "gemini-4-neon-high")?.pricing).toEqual(catalogPrice("gemini", "gemini-4-neon")!.pricing);
    expect(catalogPrice("gemini", "models/gemini-4-neon")?.pricing).toMatchObject({ input: 3, output: 15 });
    // A vendor prefix names the vendor, whoever lists it.
    expect(catalogPrice("opencode", "openai/gpt-6.2-sol")?.pricing).toMatchObject({ input: 2, output: 10 });
    expect(catalogPrice("vertex", "google/gemini-4-neon")?.pricing).toMatchObject({ input: 3, output: 15 });
    // Not a model anyone lists a price for, or a provider with no vendor: nothing, never a guess.
    expect(catalogPrice("codex", "codex-auto-review")).toBeUndefined();
    expect(catalogPrice("ollama", "gpt-6.2-sol")).toBeUndefined();
    expect(catalogPrice("codex", "gpt-99-nova")).toBeUndefined();
});

test("a long prompt is priced at the catalog's long rates", () => {
    const model = { provider: "openai", id: "gpt-6.1-terra", ...catalogPrice("openai", "gpt-6.1-terra") };
    const use = (inputTokens: number) => ({ inputTokens, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0 });
    expect(costOf(use(100_000), model).usd).toBeCloseTo(0.1 + 5);
    expect(costOf(use(300_000), model).usd).toBeCloseTo(0.6 + 7.5);
});

test("the generator keeps priced models of the first-party vendors, with the first long-prompt tier", () => {
    const catalog = toCatalog({
        openai: { models: {
            "GPT-Z": { cost: { input: 2, output: 10, cache_read: 0.2, tiers: [{ input: 8, output: 30, tier: { type: "context", size: 500_000 } }, { input: 4, output: 15, cache_read: 0.4, tier: { type: "context", size: 272_000 } }] } },
            "free-one": { cost: { input: 0, output: 0 } },
            "no-price": {},
            "half": { cost: { input: 1 } },
        } },
        google: { models: { "gem-a": { cost: { input: 3, output: 15, cache_write: 1 } } } },
        someoneelse: { models: { "gpt-z": { cost: { input: 99, output: 99 } } } },
    });
    expect(catalog.openai).toEqual({ "gpt-z": [2, 10, 0.2, null, 272_000, 4, 15, 0.4, null] });
    expect(catalog.google).toEqual({ "gem-a": [3, 15, null, 1] });
    expect(Object.keys(catalog)).not.toContain("someoneelse");
    expect(render(catalog, "2026-01-01")).toContain('"gpt-z": [2,10,0.2,null,272000,4,15,0.4,null],');
});

test("the catalog in the repository is whole", () => {
    const rows = Object.values(PRICES).flatMap((v) => Object.values(v));
    expect(rows.length).toBeGreaterThan(50);
    for (const r of rows) {
        expect(r.length === 4 || r.length === 9).toBe(true);
        expect(typeof r[0] === "number" && typeof r[1] === "number").toBe(true);
    }
});

test("a fast turn of a newer GPT model with no fast price listed is guessed at twice its standard price", async () => {
    const { fastPriceGuessed } = await import("../src/providers/pricing");
    const terra = { provider: "openai", id: "gpt-6.1-terra", ...catalogPrice("openai", "gpt-6.1-terra") };
    const use = { inputTokens: 100_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, fastMode: true };
    expect(fastPriceGuessed(terra)).toBe(true);
    expect(costOf(use, terra)).toMatchObject({ unknown: false });
    expect(costOf(use, terra).usd).toBeCloseTo(2 * (0.1 + 5));
    // A listed fast price is used as it is; another family's isn't guessed.
    expect(fastPriceGuessed({ ...terra, fastPricing: { input: 3, output: 9 } })).toBe(false);
    expect(costOf(use, { provider: "google", id: "gemini-4-neon", ...catalogPrice("gemini", "gemini-4-neon") }).unknown).toBe(true);
});
