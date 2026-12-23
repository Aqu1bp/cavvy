// Prices and fast mode of the models an API provider lists: what a saved listing may not hold on to, and which of
// the catalog, models.dev and OpenRouter gives the price.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "fs";
import { dirname } from "path";
import { isolate } from "./helpers/isolate";

const iso = isolate();
const KEYS = ["OPENAI_API_KEY", "OPENROUTER_API_KEY", "GEMINI_API_KEY"];
const { cachedListings, listAllModels, resolveModelInfo } = await import("../src/providers/models");
const { livePrices } = await import("../src/providers/live-prices");
const { forgetCachedKeys } = await import("../src/auth/credentials");
const { getProvider, resolveBaseUrl } = await import("../src/providers/registry");
const { catalogPrice } = await import("../src/providers/price-catalog");
const { paths } = await import("../src/config/paths");

const realFetch = globalThis.fetch;
const listUrl = process.env.CAVVY_PRICES_URL;
const reset = () => {
    globalThis.fetch = realFetch;
    process.env.CAVVY_PRICES_URL = listUrl;
};
// Another file in this process may have looked for these keys and remembered there were none.
beforeEach(() => { reset(); for (const k of KEYS) process.env[k] = "listing-prices-test-key"; forgetCachedKeys(); rmSync(dirname(paths.modelCache()), { recursive: true, force: true }); mkdirSync(dirname(paths.modelCache()), { recursive: true }); });
afterAll(() => { reset(); for (const k of KEYS) delete process.env[k]; forgetCachedKeys(); iso.cleanup(); });

/** With the configuration it was listed under (providerConfiguration), without which a listing isn't used. */
const configuration = (provider: string) => { const d = getProvider(provider)!; return JSON.stringify([resolveBaseUrl(d), d.deepseekCompat, d.modelEffortLevels]); };
const saveListing = (provider: string, models: object[]) => writeFileSync(paths.modelCache(), JSON.stringify({ version: 3, providers: { [provider]: { fetchedAt: Date.now(), fp: "fixture", configuration: configuration(provider), models: models.map((m) => ({ provider, ...m })) } } }));
const saveLive = (prices: object) => writeFileSync(paths.livePrices(), JSON.stringify({ version: 1, at: Date.now(), ok: true, prices, fast: {} }));
const cached = (provider: string, id: string) => cachedListings().find((l) => l.provider.id === provider)!.models.find((m) => m.id === id)!;

test("a guess saved with a listing gives way to models.dev's price once it's there", () => {
    const guess = { pricing: { input: 8, output: 40 }, pricingEstimated: true };
    saveListing("openai", [{ id: "gpt-6.99-astra", ...guess }]);
    expect(resolveModelInfo("openai:gpt-6.99-astra")).toMatchObject(guess);
    saveLive({ openai: { "gpt-6.99-astra": [6, 30, null, null] } });
    expect(resolveModelInfo("openai:gpt-6.99-astra")).toMatchObject({ pricing: { input: 6, output: 30 }, pricingEstimated: true });
    expect(cached("openai", "gpt-6.99-astra")).toMatchObject({ pricing: { input: 6, output: 30 } });
    // xAI gives its own prices, which stay; one borrowed for it is a guess like any other.
    saveListing("xai", [{ id: "grok-99", ...guess }, { id: "grok-98", pricing: { input: 2, output: 6 } }]);
    saveLive({ xai: { "grok-99": [3, 9, null, null], "grok-98": [50, 50, null, null] } });
    expect(cached("xai", "grok-98")).toBeDefined();
    expect(resolveModelInfo("xai:grok-99")!.pricing).toEqual({ input: 3, output: 9 });
    expect(resolveModelInfo("xai:grok-98")!.pricing).toEqual({ input: 2, output: 6 });
    // Claude's guess is the tables' (anthropic-models.ts), put on each time the listing is read.
    saveListing("anthropic", [{ id: "claude-opus-9" }]);
    saveLive({ anthropic: { "claude-opus-9": [3, 15, null, null] } });
    expect(cached("anthropic", "claude-opus-9").pricing).toEqual({ input: 3, output: 15 });
    expect(resolveModelInfo("anthropic:claude-opus-9")!.pricing).toEqual({ input: 3, output: 15 });
});

test("fast mode is today's, not what was saved with a listing", () => {
    saveListing("anthropic", [{ id: "claude-opus-4-8", supportsFastMode: true, fastPricing: { input: 10, output: 50 } }, { id: "claude-fable-5-2" }]);
    expect(cached("anthropic", "claude-opus-4-8").supportsFastMode).toBeUndefined();
    expect(cached("anthropic", "claude-fable-5-2")).toMatchObject({ supportsFastMode: true, fastPricing: { input: 16, output: 80 } });
    expect(resolveModelInfo("anthropic:claude-fable-5-2")!.supportsFastMode).toBe(true);
});

test("OpenRouter still gives a priced model its window, and its price goes before a family's", async () => {
    const routed = (id: string, price: string) => ({ id, context_length: 128_000, supported_parameters: ["tools"], architecture: { input_modalities: ["text"] }, pricing: { prompt: price, completion: price } });
    globalThis.fetch = (async (input: any) => {
        const url = String(input?.url ?? input);
        if (url.includes("openrouter.ai")) return Response.json({ data: [routed("openai/gpt-4o", "0.000099"), routed("openai/gpt-6.99-astra", "0.000007")] });
        if (url.includes("api.openai.com")) return Response.json({ data: [{ id: "gpt-4o", created: 1 }, { id: "gpt-6.99-astra", created: 1 }] });
        return new Response("", { status: 503 });
    }) as typeof fetch;
    const models = (await listAllModels({ refresh: true })).find((l) => l.provider.id === "openai")!.models;
    expect(models.find((m) => m.id === "gpt-4o")).toMatchObject({ contextWindow: 128_000, pricing: catalogPrice("openai", "gpt-4o")!.pricing });
    const newer = models.find((m) => m.id === "gpt-6.99-astra")!;
    expect(newer.pricing!.input).toBeCloseTo(7);
    expect(newer.pricingEstimated).toBe(true);
    // Without the long-prompt rates of the family it isn't priced as.
    expect(newer.pricingLong).toBeUndefined();
    expect(newer.longContextThreshold).toBeUndefined();
});

test("a listing that doesn't say when its models came out still has a new one's price looked up", async () => {
    process.env.CAVVY_PRICES_URL = "http://prices.invalid/";
    let asked = 0, list = ["gemini-4-neon"];
    const filler = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`m-${i}`, { cost: { input: 1, output: 1 } }]));
    globalThis.fetch = (async (input: any) => {
        const url = String(input?.url ?? input);
        if (url.startsWith("http://prices.invalid")) { asked++; return Response.json({ google: { models: { "gemini-newname": { cost: { input: 1.5, output: 7.5 } } } }, mistral: { models: filler } }); }
        if (url.includes("generativelanguage")) return Response.json({ models: list.map((name) => ({ name: `models/${name}`, supportedGenerationMethods: ["generateContent"] })) });
        return new Response("", { status: 503 });
    }) as typeof fetch;
    await listAllModels({ refresh: true });
    expect(asked).toBe(0);
    list = ["gemini-4-neon", "gemini-newname"];
    await listAllModels({ refresh: true });
    for (let i = 0; i < 100 && !livePrices(); i++) await Bun.sleep(10);
    expect(asked).toBe(1);
    expect(cached("gemini", "gemini-newname").pricing).toEqual({ input: 1.5, output: 7.5 });
});
