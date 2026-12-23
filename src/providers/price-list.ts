// models.dev's public price list, as the rows Cavvy keeps: read by scripts/update-prices.ts for the catalog the app
// ships, and by live-prices.ts for a model newer than that.

export const PRICE_LIST = "https://models.dev/api.json";
/** models.dev's provider ids for the vendors whose own prices these are. */
export const VENDORS = ["anthropic", "openai", "google", "xai", "deepseek", "mistral"] as const;

/** [input, output, cacheRead, cacheWrite] and, with a long-prompt tier, [threshold, input, output, cacheRead, cacheWrite] after it; null where the list has no rate. */
export type Row = (number | null)[];
/** By vendor, then model id. */
export type Rows = Record<string, Record<string, Row>>;
/** What a model cost before: each row until a day (UTC), oldest first. */
export type Ended = Record<string, Record<string, [until: string, row: Row][]>>;

type Rates = { input?: number; output?: number; cache_read?: number; cache_write?: number };
type Cost = Rates & { tiers?: (Rates & { tier?: { type?: string; size?: number } })[] };
type Listed = { cost?: Cost; experimental?: { modes?: { fast?: { cost?: Rates } } } | null };
export type PriceListAnswer = Record<string, { models?: Record<string, Listed> }>;

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
/** A model that costs nothing isn't a price to estimate with. */
const priced = (c: Rates | undefined): c is Rates => Boolean(c) && num(c!.input) !== null && num(c!.output) !== null && !(c!.input === 0 && c!.output === 0);
const rates = (c: Rates): Row => [c.input!, c.output!, num(c.cache_read), num(c.cache_write)];

function rowsOf(api: PriceListAnswer, row: (m: Listed) => Row | undefined): Rows {
    const out: Rows = {};
    for (const vendor of VENDORS) {
        const rows: Record<string, Row> = {};
        for (const id of Object.keys(api[vendor]?.models ?? {}).sort()) {
            const r = row(api[vendor]!.models![id]!);
            if (r) rows[id.toLowerCase()] = r;
        }
        out[vendor] = rows;
    }
    return out;
}

/** The list's prices: priced text models only, ids sorted so a rerun changes only what changed. */
export function toCatalog(api: PriceListAnswer): Rows {
    return rowsOf(api, ({ cost: c }) => {
        if (!priced(c)) return undefined;
        const row = rates(c);
        const long = (c.tiers ?? []).filter((t) => t.tier?.type === "context" && num(t.tier.size) && num(t.input) !== null && num(t.output) !== null).sort((a, b) => a.tier!.size! - b.tier!.size!)[0];
        if (long) row.push(long.tier!.size!, ...rates(long));
        return row;
    });
}

/** What the models with a fast mode on their maker's own API cost in it. */
export function toFast(api: PriceListAnswer): Rows {
    return rowsOf(api, (m) => {
        const c = m.experimental?.modes?.fast?.cost;
        return priced(c) ? rates(c) : undefined;
    });
}
