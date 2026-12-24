// Static knowledge about Anthropic models, used when the Models API doesn't
// tell us (pricing is never in the API; capabilities are, when it's reachable).
// Source: Anthropic model catalog as of 2026-12.

import type { EffortDepth } from "../config/settings";

export interface AnthropicTraits {
    /** Accepts thinking: {type: "adaptive"}. */
    adaptive: boolean;
    /** Supports manual extended thinking on a non-adaptive model. */
    budget?: boolean;
    /** Native output_config.effort levels, separate from our manual budget mapping. */
    effort: EffortDepth[];
    /** Supports thinking.display = "updates" (between-tool progress notes). */
    displayUpdates: boolean;
    /** How to ask for no extended thinking, where the model allows it (Sonnet 5.5 refuses "disabled"). */
    thinkingOff?: "between_tools";
    /** Server-side refusal fallback ("default" form). */
    fallbacks: boolean;
    /** Supports the dynamic-filtering web search tool version. */
    webSearchVersion: "web_search_20260209" | "web_search_20250305";
    contextWindow: number;
    maxOutput: number;
    pricing: { input: number; output: number; cacheRead: number; cacheWrite: number };
    pricingLong?: AnthropicTraits["pricing"];
    longContextThreshold?: number;
}

// Cavvy effort -> manual thinking tokens. Keep even max below the older
// Opus 4 output ceiling (32k), leaving room for the answer at default limits.
// https://platform.claude.com/docs/en/build-with-claude/extended-thinking
export const ANTHROPIC_THINKING_BUDGETS: Record<EffortDepth, number> = {
    low: 1024,
    medium: 4096,
    high: 8192,
    xhigh: 16384,
    max: 24576,
};
export const ANTHROPIC_BUDGET_EFFORTS = Object.keys(ANTHROPIC_THINKING_BUDGETS) as EffortDepth[];

const ALL: EffortDepth[] = ["low", "medium", "high", "xhigh", "max"];
const NO_XHIGH: EffortDepth[] = ["low", "medium", "high", "max"];

/** 3 * 0.1 is 0.3, not 0.30000000000000004. */
const exact = (n: number) => Number(n.toPrecision(12));
function price(input: number, output: number, cacheRead = exact(input * 0.1)): AnthropicTraits["pricing"] {
    return { input, output, cacheRead, cacheWrite: exact(input * 1.25) };
}

const TABLE: [RegExp, AnthropicTraits][] = [
    [/^claude-(fable|mythos)-5-2/, { adaptive: true, effort: ALL, displayUpdates: true, fallbacks: true, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(8, 40, 0.2) }],
    [/^claude-(fable|mythos)-5-1/, { adaptive: true, effort: ALL, displayUpdates: true, fallbacks: true, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(10, 50, 0.25) }],
    [/^claude-(fable|mythos)-5(?!-)/, { adaptive: true, effort: ALL, displayUpdates: true, fallbacks: false, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(10, 50, 1) }],
    // Thinking can't be turned off on the 5.6 models, Sonnet included: "between_tools" is refused too.
    [/^claude-opus-5-6/, { adaptive: true, effort: ALL, displayUpdates: true, fallbacks: true, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(4, 20, 0.2) }],
    [/^claude-opus-5-5/, { adaptive: true, effort: ALL, displayUpdates: true, fallbacks: true, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(4, 20, 0.2) }],
    [/^claude-opus-5(?!-)/, { adaptive: true, effort: ALL, displayUpdates: false, fallbacks: true, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(5, 25) }],
    [/^claude-opus-4-[78]/, { adaptive: true, effort: ALL, displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(5, 25) }],
    [/^claude-opus-4-6/, { adaptive: true, effort: NO_XHIGH, displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(5, 25) }],
    [/^claude-sonnet-5-6/, { adaptive: true, effort: ALL, displayUpdates: true, fallbacks: true, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(2, 10, 0.1) }],
    [/^claude-sonnet-5-5/, { adaptive: true, effort: ALL, displayUpdates: true, thinkingOff: "between_tools", fallbacks: true, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(2, 10, 0.1) }],
    [/^claude-sonnet-5(?!-)/, { adaptive: true, effort: ALL, displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(2, 10) }],
    [/^claude-sonnet-4-6/, { adaptive: true, effort: NO_XHIGH, displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20260209", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(3, 15) }],
    [/^claude-haiku-5-5/, { adaptive: true, effort: ALL, displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20250305", contextWindow: 1_000_000, maxOutput: 128_000, pricing: price(0.1, 0.5), pricingLong: price(0.5, 2.5), longContextThreshold: 100_000 }],
    [/^claude-haiku-4-5/, { adaptive: false, budget: true, effort: [], displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20250305", contextWindow: 200_000, maxOutput: 64_000, pricing: price(1, 5) }],
    [/^claude-opus-4-5/, { adaptive: false, budget: true, effort: ["low", "medium", "high"], displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20250305", contextWindow: 200_000, maxOutput: 64_000, pricing: price(5, 25) }],
    [/^claude-sonnet-4-5/, { adaptive: false, budget: true, effort: [], displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20250305", contextWindow: 200_000, maxOutput: 64_000, pricing: price(3, 15) }],
    [/^claude-opus-4/, { adaptive: false, budget: true, effort: [], displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20250305", contextWindow: 200_000, maxOutput: 32_000, pricing: price(15, 75) }],
    [/^claude-sonnet-4/, { adaptive: false, budget: true, effort: [], displayUpdates: false, fallbacks: false, webSearchVersion: "web_search_20250305", contextWindow: 200_000, maxOutput: 64_000, pricing: price(3, 15) }],
];

const UNKNOWN: AnthropicTraits = {
    adaptive: false,
    effort: [],
    displayUpdates: false,
    fallbacks: false,
    webSearchVersion: "web_search_20250305",
    contextWindow: 200_000,
    maxOutput: 32_000,
    pricing: price(3, 15),
};

/** A newer model of a family this table knows, sized and priced like the family's latest here until the table lists it. */
const FAMILIES: [RegExp, string][] = [
    [/^claude-(fable|mythos)-\d/, "claude-fable-5-2"],
    [/^claude-opus-\d/, "claude-opus-5-6"],
    [/^claude-sonnet-\d/, "claude-sonnet-5-6"],
    [/^claude-haiku-\d/, "claude-haiku-5-5"],
];

const listed = (id: string) => TABLE.find(([re]) => re.test(id))?.[1];
const latestOfFamily = (id: string) => {
    const f = FAMILIES.find(([re]) => re.test(id));
    return f ? listed(f[1]) : undefined;
};

export function anthropicTraits(id: string): AnthropicTraits {
    const t = listed(id);
    if (t) return t;
    // Only size and price carry over: what a request may ask of the model stays conservative.
    const f = latestOfFamily(id);
    return f ? { ...UNKNOWN, contextWindow: f.contextWindow, maxOutput: f.maxOutput, pricing: f.pricing, pricingLong: f.pricingLong, longContextThreshold: f.longContextThreshold } : UNKNOWN;
}

/** A model's list price, `estimated` when it's a family's newer model priced like its latest here; undefined for any other model. */
export function anthropicPricing(id: string): { pricing: AnthropicTraits["pricing"]; estimated: boolean } | undefined {
    const t = listed(id);
    if (t) return { pricing: t.pricing, estimated: false };
    const f = latestOfFamily(id);
    return f && { pricing: f.pricing, estimated: true };
}

/** The window Claude Code gives a model: 1M when its id says so ("…[1m]"), else the model's; undefined when it's unknown. */
export function claudeCodeWindow(id: string | undefined): number | undefined {
    if (!id) return undefined;
    if (/\[1m\]$/i.test(id)) return 1_000_000;
    return (listed(id) ?? latestOfFamily(id))?.contextWindow;
}

/** Known current models, offered when the Models API can't be reached. */
export const ANTHROPIC_FALLBACK_MODELS: { id: string; name: string }[] = [
    { id: "claude-fable-5-2", name: "Claude Fable 5.2" },
    { id: "claude-fable-5-1", name: "Claude Fable 5.1" },
    { id: "claude-opus-5-6", name: "Claude Opus 5.6" },
    { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6" },
    { id: "claude-opus-5-5", name: "Claude Opus 5.5" },
    { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5" },
    { id: "claude-haiku-5-5", name: "Claude Haiku 5.5" },
    { id: "claude-opus-5", name: "Claude Opus 5" },
    { id: "claude-sonnet-5", name: "Claude Sonnet 5" },
    { id: "claude-opus-4-8", name: "Claude Opus 4.8" },
    { id: "claude-haiku-4-5", name: "Claude Haiku 4.5" },
];
