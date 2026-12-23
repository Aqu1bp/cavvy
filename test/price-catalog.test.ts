// The generated price catalog (src/providers/price-catalog.ts, scripts/update-prices.ts): which model an id is
// priced as, and what the generator keeps from a price list.
import { expect, test } from "bun:test";
import { isolate } from "./helpers/isolate";
import { catalogFast, catalogPrice, notListed, priceChanges } from "../src/providers/price-catalog";
import { FAST_PRICES, FAST_PRICES_BEFORE, PRICES, PRICES_BEFORE } from "../src/providers/price-catalog.data";
import { toCatalog, toFast } from "../src/providers/price-list";
import { merge, render } from "../scripts/update-prices";
import { costOf } from "../src/providers/pricing";

// A home of its own, before anything reads settings: the model lookup below reads the listing cache.
const isolated = isolate();

// A catalog of the tests' own: the checked-in one changes with the makers' prices.
const FIX = {
    openai: { "gpt-t": [1, 5, 0.05, 1.25, 272_000, 2, 7.5, 0.1, 2.5], "gpt-s": [2, 10, 0.1, null] },
    google: { "gemini-n": [3, 15, 0.15, null] },
    anthropic: { "claude-o-5": [4, 20, 0.2, 5] },
};
const none = { prices: {}, before: {}, fast: {}, fastBefore: {} };
const at = (provider: string, id: string) => catalogPrice(provider, id, Date.now(), { ...none, prices: FIX });

test("a CLI's model is priced as its maker's, under the id the CLI gives it", () => {
    // Codex's are OpenAI's.
    expect(at("codex", "gpt-t")).toEqual({ pricing: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 }, longContextThreshold: 272_000, pricingLong: { input: 2, output: 7.5, cacheRead: 0.1, cacheWrite: 2.5 } });
    expect(at("codex", "gpt-s")).toEqual({ pricing: { input: 2, output: 10, cacheRead: 0.1 } });
    // Antigravity names a model with its effort: the model's own price. Its Claude models are Anthropic's.
    expect(at("antigravity", "gemini-n-high")).toEqual(at("gemini", "gemini-n"));
    expect(at("antigravity", "claude-o-5-high")?.pricing).toMatchObject({ input: 4, output: 20 });
    expect(at("gemini", "models/gemini-n")?.pricing).toMatchObject({ input: 3, output: 15 });
    // A dated snapshot is its model.
    expect(at("anthropic", "claude-o-5-20260101")?.pricing).toMatchObject({ input: 4 });
    // A vendor prefix names the vendor; a CLI's own prefix leaves it to the name.
    expect(at("opencode", "openai/gpt-s")?.pricing).toMatchObject({ input: 2, output: 10 });
    expect(at("opencode", "opencode/claude-o-5")?.pricing).toMatchObject({ input: 4, output: 20 });
    expect(at("vertex", "google/gemini-n")?.pricing).toMatchObject({ input: 3, output: 15 });
    // An API provider's models are its own, whatever they're called: only a CLI that serves several makers' goes by the name.
    expect(catalogPrice("mistral", "gpt-s", Date.now(), { ...none, prices: { ...FIX, mistral: { "gpt-s": [9, 9, null, null] } } })?.pricing).toMatchObject({ input: 9 });
    expect(at("gemini", "claude-o-5")).toBeUndefined();
    // Not a model anyone lists a price for: nothing, never a guess. Nor a gateway's or a local server's, whatever it's called.
    expect(at("codex", "codex-auto-review")).toBeUndefined();
    expect(at("codex", "gpt-99-nova")).toBeUndefined();
    expect(at("ollama", "gpt-s")).toBeUndefined();
    expect(at("openrouter", "openai/gpt-s")).toBeUndefined();
});

test("a long prompt is priced at the catalog's long rates", () => {
    const model = { provider: "openai", id: "gpt-t", ...at("openai", "gpt-t") };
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
    expect(toFast({ openai: { models: { "gpt-z": { cost: { input: 2, output: 10 }, experimental: { modes: { fast: { cost: { input: 4, output: 20 } } } } }, "gpt-y": { cost: { input: 2, output: 10 } } } } }).openai).toEqual({ "gpt-z": [4, 20, null, null] });
    expect(render({ prices: catalog, before: {}, fast: {}, fastBefore: {} }, "2026-01-01")).toContain('"gpt-z": [2,10,0.2,null,272000,4,15,0.4,null],');
});

test("the updater keeps what a model cost: a changed price with the day it ended, a dropped model's last one", () => {
    const last = { openai: { "gpt-old": [1, 2, null, null], "gpt-s": [2, 10, 0.1, null] }, mistral: { "m-old": [3, 4, null, null] } };
    const fresh = { openai: { "gpt-s": [3, 12, 0.1, null], "gpt-new": [5, 6, null, null] } };
    const { rows, before } = merge(fresh, last, { openai: { "gpt-s": [["2026-01-01", [9, 9, null, null]]] } }, "2026-06-01", "keep");
    expect(rows).toEqual({ openai: { "gpt-new": [5, 6, null, null], "gpt-old": [1, 2, null, null], "gpt-s": [3, 12, 0.1, null] }, mistral: { "m-old": [3, 4, null, null] } });
    expect(before).toEqual({ openai: { "gpt-s": [["2026-01-01", [9, 9, null, null]], ["2026-06-01", [2, 10, 0.1, null]]] } });
    // Sorted, so a rerun changes only what changed; and one with nothing new changes nothing.
    expect(Object.keys(rows.openai!)).toEqual(["gpt-new", "gpt-old", "gpt-s"]);
    expect(merge(fresh, rows, before, "2026-06-08", "keep")).toMatchObject({ rows, before });
    // Fast mode withdrawn: its price ends, so it isn't offered.
    expect(merge({ openai: {} }, { openai: { "gpt-s": [4, 20, null, null] } }, {}, "2026-06-01", "end")).toMatchObject({ rows: { openai: {} }, before: { openai: { "gpt-s": [["2026-06-01", [4, 20, null, null]]] } } });
});

test("a day set by hand for a price that ends later is left alone by the updater", () => {
    const before = { google: { "gem-f": [["2027-01-01", [1, 5, null, null]]] as [string, number[]][] } };
    const now = { google: { "gem-f": [2, 10, null, null] } };
    expect(merge({ google: { "gem-f": [2, 11, null, null] } }, now, before, "2026-12-24", "keep").before).toEqual(before);
});

test("a turn is priced at what its model cost then", () => {
    const lists = { ...none, prices: { openai: { "gpt-s": [5, 30, null, null] } }, before: { openai: { "gpt-s": [["2026-01-01", [1, 2, null, null]], ["2026-12-01", [4, 20, null, null]]] as [string, number[]][] } } };
    const on = (day: string) => catalogPrice("codex", "gpt-s-high", Date.parse(day), lists)?.pricing.input;
    expect(on("2025-12-31T23:59:59Z")).toBe(1);
    expect(on("2026-01-01T00:00:00Z")).toBe(4);
    expect(on("2026-11-30T23:59:59Z")).toBe(4);
    expect(on("2026-12-01T00:00:00Z")).toBe(5);
    expect(priceChanges("codex", "gpt-s", lists)).toEqual([Date.parse("2026-01-01"), Date.parse("2026-12-01")]);
});

test("a model the catalog doesn't have: models.dev's price, else its family's newest, both estimates; a known one keeps its own", () => {
    const lists = { ...none, prices: { openai: { "gpt-6.2-astra": [8, 40, null, null], "gpt-6-astra": [10, 50, null, null], "gpt-6.10-astra": [7, 35, null, null] }, google: { "gemini-4-neon": [3, 15, null, null] }, anthropic: { "claude-opus-5": [5, 25, null, null] } } };
    const live = { prices: { openai: { "gpt-6.2-astra": [99, 99, null, null], "gpt-6.4-astra": [6, 30, null, null] }, google: { "gemini-newname": [1, 5, null, null] } }, fast: {} };
    const price = (provider: string, id: string, l: object = lists) => catalogPrice(provider, id, Date.now(), l as typeof lists);
    // Its number is read as one: 6.10 is newer than 6.2.
    expect(price("codex", "gpt-7-astra")).toEqual({ pricing: { input: 7, output: 35 }, pricingEstimated: true });
    expect(price("antigravity", "gemini-5-neon-high")).toEqual({ pricing: { input: 3, output: 15 }, pricingEstimated: true });
    // A name nobody has heard of isn't guessed, nor a Claude model here (anthropic-models.ts does those).
    expect(price("antigravity", "gemini-newname-high")).toBeUndefined();
    expect(price("codex", "gpt-7-nova")).toBeUndefined();
    expect(price("claude-code", "claude-opus-9")).toBeUndefined();
    expect(notListed("antigravity", "gemini-newname-high", lists)).toBe(true);
    const asked = { ...lists, live };
    expect(price("antigravity", "gemini-newname-high", asked)).toEqual({ pricing: { input: 1, output: 5 }, pricingEstimated: true });
    expect(price("codex", "gpt-6.4-astra", asked)).toEqual({ pricing: { input: 6, output: 30 }, pricingEstimated: true });
    expect(price("codex", "gpt-6.2-astra", asked)).toEqual({ pricing: { input: 8, output: 40 } });
    expect(notListed("antigravity", "gemini-newname-high", asked)).toBe(false);
    expect(notListed("openrouter", "anything", lists)).toBe(false);
});

test("a family's price is what its newest cost then, with a rise still to come", () => {
    const lists = { ...none, prices: { google: { "gemini-3.8-flash": [1.5, 7.5, null, null] } }, before: { google: { "gemini-3.8-flash": [["2027-01-01", [0.75, 3.75, null, null]]] as [string, number[]][] } } };
    const on = (day: string) => catalogPrice("gemini", "gemini-3.9-flash", Date.parse(day), lists as object as Parameters<typeof catalogPrice>[3]);
    expect(on("2026-12-31T23:59:59Z")).toEqual({ pricing: { input: 0.75, output: 3.75 }, pricingEstimated: true });
    expect(on("2027-01-01T00:00:00Z")!.pricing.input).toBe(1.5);
    // Usage prices turns from before and after that day apart.
    expect(priceChanges("gemini", "gemini-3.9-flash", lists as object as Parameters<typeof priceChanges>[2])).toEqual([Date.parse("2027-01-01")]);
});

test("a fast price only models.dev gives is said to be unchecked", () => {
    const lists = { ...none, prices: FIX, fast: { openai: { "gpt-s": [4, 20, null, null] } }, live: { prices: {}, fast: { openai: { "gpt-s": [9, 9, null, null], "gpt-t": [2, 10, null, null] } } } };
    expect(catalogFast("codex", "gpt-s", Date.now(), lists)).toEqual({ pricing: { input: 4, output: 20 }, offered: true, estimated: false });
    expect(catalogFast("codex", "gpt-t", Date.now(), lists)).toEqual({ pricing: { input: 2, output: 10 }, offered: false, estimated: true });
});

test("the catalog in the repository is whole", () => {
    expect(Object.values(PRICES).flatMap((v) => Object.values(v)).length).toBeGreaterThan(50);
    const ended = [PRICES_BEFORE, FAST_PRICES_BEFORE].flatMap((b) => Object.values(b).flatMap((v) => Object.values(v)));
    for (const was of ended) {
        const days = was.map(([until]) => until);
        expect(days.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)))).toBe(true);
        expect(days).toEqual([...new Set(days)].sort());
    }
    const rows = [...[PRICES, FAST_PRICES].flatMap((t) => Object.values(t).flatMap((v) => Object.values(v))), ...ended.flat().map(([, row]) => row)];
    for (const r of rows) {
        expect(r.length === 4 || r.length === 9).toBe(true);
        expect(typeof r[0] === "number" && typeof r[1] === "number").toBe(true);
    }
});

test("a fast turn of a newer GPT model with no fast price listed is guessed at twice its standard price", async () => {
    const { fastPriceGuessed } = await import("../src/providers/pricing");
    const terra = { provider: "openai", id: "gpt-6.1-terra", pricing: { input: 1, output: 5, cacheRead: 0.05, cacheWrite: 1.25 } };
    const use = { inputTokens: 100_000, outputTokens: 1_000_000, cacheReadTokens: 0, cacheWriteTokens: 0, fastMode: true };
    expect(fastPriceGuessed(terra)).toBe(true);
    expect(costOf(use, terra)).toMatchObject({ unknown: false });
    expect(costOf(use, terra).usd).toBeCloseTo(2 * (0.1 + 5));
    // A listed fast price is used as it is; another family's isn't guessed.
    expect(fastPriceGuessed({ ...terra, fastPricing: { input: 3, output: 9 } })).toBe(false);
    expect(costOf(use, { provider: "google", id: "gemini-4-neon", pricing: { input: 3, output: 15 } }).unknown).toBe(true);
});

test("an API provider's model is priced from the catalog when read, and the price isn't saved with its listing", async () => {
    try {
        const { resolveModelInfo } = await import("../src/providers/models");
        const id = Object.keys(PRICES.google!)[0]!;
        // Gemini's own listing gives no prices; nothing is cached here, so this is the lookup alone.
        const first = resolveModelInfo(`gemini:${id}`);
        expect(first?.pricing).toEqual(catalogPrice("gemini", id)!.pricing);
        // A copy each time: a price is never written back onto what the lookup started from.
        expect(resolveModelInfo(`gemini:${id}`)).not.toBe(first);
        // A CLI's models get no price here: what a plan's turn would have cost is Usage's to say.
        expect(resolveModelInfo(`antigravity:${id}`)?.pricing).toBeUndefined();
        // A model the listing cache has, without a price: every way of reading it gives the catalog's, and the
        // cache file is left as it was.
        const { cachedListings, lookupModel } = await import("../src/providers/models");
        const { paths } = await import("../src/config/paths");
        const { mkdirSync, readFileSync } = await import("fs");
        const { dirname } = await import("path");
        const listed = Object.keys(PRICES.openai!)[0]!;
        const want = catalogPrice("openai", listed)!.pricing;
        const file = paths.modelCache();
        mkdirSync(dirname(file), { recursive: true });
        const saved = JSON.stringify({ version: 3, providers: { openai: { fetchedAt: Date.now(), fp: "fixture", models: [{ provider: "openai", id: listed, contextWindow: 123 }] } } });
        await Bun.write(file, saved);
        expect(resolveModelInfo(`openai:${listed}`)).toMatchObject({ pricing: want, contextWindow: 123 });
        expect(await lookupModel(`openai:${listed}`)).toMatchObject({ pricing: want, contextWindow: 123 });
        expect(cachedListings().find((l) => l.provider.id === "openai")!.models[0]).toMatchObject({ pricing: want });
        expect(readFileSync(file, "utf8")).toBe(saved);
    } finally {
        isolated.cleanup();
    }
});
