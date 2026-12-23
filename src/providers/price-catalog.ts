// What a model costs. In order: the catalog the app ships (scripts/update-prices.ts writes it, a person reads each
// change), then models.dev's own list for a model newer than that (live-prices.ts), then what the model's family last
// cost. The last two are marked estimated ("~"). A price is asked for as of a time: a turn is priced at what its
// model cost then, not at what it costs since.

import { livePrices } from "./live-prices";
import { FAST_PRICES, FAST_PRICES_BEFORE, PRICES, PRICES_BEFORE } from "./price-catalog.data";
import type { Ended, Row, Rows } from "./price-list";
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
/** Vendors that number their models: a newer one is taken to cost what the last of its name did. Claude's are anthropic-models.ts's. */
const NUMBERED = new Set(["openai", "google", "xai"]);
/** Fast prices of models whose maker lists one but not for its own API (2026-12: Opus 5.6, on Google Cloud only): a turn recorded as fast is priced, and fast mode isn't offered. */
const FAST_ELSEWHERE: Rows = { anthropic: { "claude-opus-5-6": [8, 40, 0.4, 10] } };

type Price = NonNullable<ModelInfo["pricing"]>;
/** `pricingEstimated`: nobody has checked it (models.dev's own answer), or it's the model's family's. */
export type CatalogPrice = { pricing: Price } & Pick<ModelInfo, "pricingLong" | "longContextThreshold" | "pricingEstimated">;
export interface PriceLists {
    prices: Rows;
    before: Ended;
    fast: Rows;
    fastBefore: Ended;
    /** models.dev's own list, for what the rest doesn't have. */
    live?: { prices: Rows; fast: Rows };
}
const shipped = (): PriceLists => ({ prices: PRICES, before: PRICES_BEFORE, fast: FAST_PRICES, fastBefore: FAST_PRICES_BEFORE, live: livePrices() });

const rates = (r: Row, at: number): Price => ({ input: r[at]!, output: r[at + 1]!, ...(r[at + 2] !== null && r[at + 2] !== undefined ? { cacheRead: r[at + 2]! } : {}), ...(r[at + 3] !== null && r[at + 3] !== undefined ? { cacheWrite: r[at + 3]! } : {}) });
const DATED = /-(20\d{6}|\d{4}-\d{2}-\d{2})$/;

/**
 * Whose model an id is and what a list may have it under: the id as listed, then without what a CLI adds to it: an
 * effort ("gemini-4-neon-high" is gemini-4-neon at that effort), then a dated snapshot's date. The maker is the id's
 * vendor prefix, else the provider's own; for a CLI that serves several makers' models, what the model's name says.
 */
function place(provider: string, id: string): { vendor: string; names: string[] } | undefined {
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
    if (!vendor) return undefined;
    const effortless = name.replace(/-(minimal|low|medium|high|xhigh|max)$/, "");
    return { vendor, names: [...new Set([name, effortless, effortless.replace(DATED, "")])] };
}

/** A model's row as of `at`: the one that ended after it, else today's, else the last it had. */
function rowAt(now: Rows, before: Ended, vendor: string, names: string[], at: number): Row | undefined {
    for (const name of names) {
        const ended = before[vendor]?.[name];
        const row = ended?.find(([until]) => at < Date.parse(until))?.[1] ?? now[vendor]?.[name] ?? ended?.at(-1)?.[1];
        if (row) return row;
    }
    return undefined;
}

const versionOf = (id: string) => (id.match(/\d+/g) ?? []).map(Number);
const family = (id: string) => id.replace(/\d+(\.\d+)?/g, "#");
/** The newest model with the same name but for its number ("gpt-6.3-astra" for "gpt-6.4-astra"). */
function newestOfFamily(vendor: string, name: string, lists: PriceLists): string | undefined {
    if (!NUMBERED.has(vendor) || !/\d/.test(name)) return undefined;
    let best: { version: number[]; id: string } | undefined;
    for (const list of [lists.prices, lists.live?.prices]) {
        for (const id of Object.keys(list?.[vendor] ?? {})) {
            if (family(id) !== family(name)) continue;
            const version = versionOf(id);
            const by = best ? version.map((v, i) => v - (best!.version[i] ?? 0)).find((d) => d !== 0) ?? version.length - best.version.length : 1;
            if (by > 0) best = { version, id };
        }
    }
    return best?.id;
}

/**
 * A model's price as of `at`, or undefined when there's nothing to go by. `provider` is the provider's id without an
 * instance's name (backends/defs.ts baseCli): one of the first-party APIs or the CLIs, never a gateway or a local
 * server (theirs aren't the makers' prices). `lists`: a test's own.
 */
export function catalogPrice(provider: string, id: string, at = Date.now(), lists = shipped()): CatalogPrice | undefined {
    const p = place(provider, id);
    if (!p) return undefined;
    let estimated = false;
    let row = rowAt(lists.prices, lists.before, p.vendor, p.names, at);
    if (!row) {
        estimated = true;
        row = rowAt(lists.live?.prices ?? {}, {}, p.vendor, p.names, at);
        const like = row ? undefined : newestOfFamily(p.vendor, p.names.at(-1)!, lists);
        if (like) row = rowAt(lists.prices, lists.before, p.vendor, [like], at) ?? rowAt(lists.live?.prices ?? {}, {}, p.vendor, [like], at);
    }
    if (!row) return undefined;
    return { pricing: rates(row, 0), ...(row.length > 4 ? { longContextThreshold: row[4]!, pricingLong: rates(row, 5) } : {}), ...(estimated ? { pricingEstimated: true } : {}) };
}

/** A model's fast price as of `at`, whether its maker's own API has fast mode for it today, and whether nobody has checked the price. */
export function catalogFast(provider: string, id: string, at = Date.now(), lists = shipped()): { pricing: Price; offered: boolean; estimated: boolean } | undefined {
    const p = place(provider, id);
    if (!p) return undefined;
    const checked = rowAt(lists.fast, lists.fastBefore, p.vendor, p.names, at) ?? rowAt(FAST_ELSEWHERE, {}, p.vendor, p.names, at);
    const row = checked ?? rowAt(lists.live?.fast ?? {}, {}, p.vendor, p.names, at);
    if (!row) return undefined;
    return { pricing: rates(row, 0), offered: p.names.some((n) => Boolean(lists.fast[p.vendor]?.[n])), estimated: !checked };
}

/** When a model's price changed, or will: a turn's price is the same as any other's between two of these. */
export function priceChanges(provider: string, id: string, lists = shipped()): number[] {
    const p = place(provider, id);
    if (!p) return [];
    // One priced as its family's newest changes with it.
    const like = notListed(provider, id, lists) ? newestOfFamily(p.vendor, p.names.at(-1)!, lists) : undefined;
    const days = [lists.before, lists.fastBefore].flatMap((b) => [...p.names, ...(like ? [like] : [])].flatMap((n) => (b[p.vendor]?.[n] ?? []).map(([until]) => Date.parse(until))));
    return [...new Set(days)].sort((a, b) => a - b);
}

/** A model the shipped catalog doesn't have, nor models.dev as last asked: worth asking it (live-prices.ts). */
export function notListed(provider: string, id: string, lists = shipped()): boolean {
    const p = place(provider, id);
    return Boolean(p) && !rowAt(lists.prices, lists.before, p!.vendor, p!.names, Date.now()) && !rowAt(lists.live?.prices ?? {}, {}, p!.vendor, p!.names, Date.now());
}
