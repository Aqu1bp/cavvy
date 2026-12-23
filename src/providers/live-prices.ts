// models.dev's price list, asked by the app itself when it meets a model the catalog it ships doesn't have, so a model
// released since has a price without waiting for a new Cavvy. Only for that: a model the catalog has keeps the price
// a person has read. Nothing about the user or the model is sent: it's a plain download of the whole public list, at
// most once a day. CAVVY_PRICES_URL names another list; empty turns this off.

import { statSync } from "fs";
import { dirname } from "path";
import { ensureDir, paths } from "../config/paths";
import { readJson, writeJson } from "../config/settings";
import { PRICE_LIST, toCatalog, toFast, type PriceListAnswer, type Rows } from "./price-list";

const DAY = 86_400_000;
/** After a failure (offline, say): sooner than a day, not at every look. */
const RETRY = 3_600_000;
const TIMEOUT = 20_000;
/** Fewer is a broken answer, not a price list. */
const ENOUGH = 50;
const VERSION = 1;

interface Saved {
    version: number;
    /** When it was last asked, and whether it answered. */
    at: number;
    ok: boolean;
    prices: Rows;
    fast: Rows;
}

let read: { file: string; mtime: number; saved: Saved | undefined } | undefined;
function saved(): Saved | undefined {
    const file = paths.livePrices();
    const mtime = statSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;
    if (read?.file !== file || read.mtime !== mtime) {
        const s = mtime ? readJson<Saved>(file) : undefined;
        read = { file, mtime, saved: s && s.version === VERSION && typeof s.prices === "object" && s.prices && typeof s.fast === "object" && s.fast ? s : undefined };
    }
    return read.saved;
}

/** The list as last fetched; undefined when it never was. */
export function livePrices(): { prices: Rows; fast: Rows } | undefined {
    return saved();
}

let asking: Promise<boolean> | undefined;
/** Asks for the list, unless it was asked for lately. True when a new one was saved. Never throws. */
export function refreshLivePrices(now = Date.now()): Promise<boolean> {
    const url = process.env.CAVVY_PRICES_URL ?? PRICE_LIST;
    if (!url) return Promise.resolve(false);
    if (asking) return asking;
    const last = saved();
    // A clock set back doesn't put it off for longer.
    if (last && now >= last.at && now - last.at < (last.ok ? DAY : RETRY)) return Promise.resolve(false);
    const save = (s: Omit<Saved, "version" | "at">) => {
        ensureDir(dirname(paths.livePrices()));
        writeJson(paths.livePrices(), { version: VERSION, at: now, ...s } satisfies Saved, 0o600);
    };
    return (asking = (async () => {
        try {
            const res = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT) });
            if (!res.ok) throw new Error(`HTTP ${res.status}`);
            const answer = (await res.json()) as PriceListAnswer;
            const prices = toCatalog(answer);
            if (Object.values(prices).reduce((n, rows) => n + Object.keys(rows).length, 0) < ENOUGH) throw new Error("not a price list");
            save({ ok: true, prices, fast: toFast(answer) });
            return true;
        } catch {
            try {
                // What it said last still stands.
                save({ ok: false, prices: last?.prices ?? {}, fast: last?.fast ?? {} });
            } catch {
                // Best-effort, like the cache it is.
            }
            return false;
        } finally {
            asking = undefined;
        }
    })());
}
