/** Stored names and menu order for Cavvy's web search setting. */
export const WEB_SEARCH = [
    { value: "auto", label: "Automatic" },
    { value: "anthropic", label: "Anthropic (built in)" },
    { value: "brave", label: "Brave" },
    { value: "tavily", label: "Tavily" },
    { value: "duckduckgo", label: "DuckDuckGo" },
    { value: "off", label: "Off" },
] as const;

export type WebSearch = (typeof WEB_SEARCH)[number]["value"];
export const WEB_SEARCH_ORDER = WEB_SEARCH.map((o) => o.value);
export const isWebSearch = (value: unknown): value is WebSearch => WEB_SEARCH_ORDER.some((v) => v === value);
