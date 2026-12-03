// Local-only history. CLI transcripts are authoritative for CLI providers;
// Cavvy records supply API providers. No authentication or network requests.
import { fastPriceGuessed, usageCostParts } from "../providers/pricing";
import { resolveModelInfo } from "../providers/models";
import { anthropicPricing } from "../providers/anthropic-models";
import { catalogPrice } from "../providers/price-catalog";
import { getProvider, readAgentConfig } from "../providers/registry";
import type { ModelInfo } from "../providers/types";
import { USAGE_DAYS, type UsageDays, type UsageSummary, type UsageTotals, type UsageRow, type UsageSource, type UsageSourceRow, type UsageBucket, type UsageAccountRow, type UsageDetailBucket, type PlanLimits } from "./protocol";
import { RpcError } from "./rpc-error";
import { attributeUsage, scanUsage, usageBounds, type UsageRecord } from "./usage-reader";
import { baseCli } from "../backends/defs";
export { usageBounds, clearUsageCache } from "./usage-reader";

export function usageDays(v: unknown): UsageDays {
    if (!USAGE_DAYS.includes(v as UsageDays)) throw new RpcError(`days must be one of ${USAGE_DAYS.join(", ")}`, "bad_request");
    return v as UsageDays;
}
function empty(): UsageTotals {
    return { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, cost: 0, planEquivalent: 0, unknown: false,
        costByType: { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, unallocated: 0 }, cacheSavings: 0 };
}
function add(a: UsageTotals, b: UsageTotals) {
    a.inputTokens += b.inputTokens;
    a.outputTokens += b.outputTokens;
    a.cacheReadTokens += b.cacheReadTokens;
    a.cacheWriteTokens += b.cacheWriteTokens;
    a.cost += b.cost;
    a.planEquivalent += b.planEquivalent;
    a.cacheSavings += b.cacheSavings;
    a.unknown ||= b.unknown;
    if (b.estimated) a.estimated = true;
    const ac = a.costByType, bc = b.costByType;
    ac.input += bc.input;
    ac.cacheRead += bc.cacheRead;
    ac.cacheWrite += bc.cacheWrite;
    ac.output += bc.output;
    ac.unallocated += bc.unallocated;
}
const labels: Record<UsageSource, string> = { "claude-code": "Claude Code plan", codex: "Codex plan", plans: "Other plans", api: "API providers" };
const ORDER = ["claude-code", "codex", "plans", "api"] as const;

/**
 * The sign-in CLIs whose usage Cavvy records itself and that run on an account's plan. Not Claude Code or Codex
 * (their own records are read, each a source of its own), and not OpenCode, which runs on a key as readily as on a
 * plan and whose saved turns don't say which.
 */
const PLAN_CLIS = new Set(["antigravity", "grok"]);
/**
 * Codex's models that OpenAI doesn't sell by the token: the reviewer its auto-review runs approvals past. Its
 * transcripts name no other model for it and no price list has it, so there's nothing to count it at.
 */
const UNLISTED = new Set(["codex-auto-review"]);

/**
 * A sign-in CLI running on its plan (as server/runs.ts billingOf has it): its usage is the plan's, shown at what the
 * API would have cost, not money spent. One given variables of its own may be sent to a paid API: counted as one.
 */
function onPlan(provider: string): boolean {
    if (!PLAN_CLIS.has(baseCli(provider)) || getProvider(provider)?.auth !== "cli") return false;
    const cfg = readAgentConfig(provider);
    return !(cfg?.env || cfg?.secretEnv);
}

export async function usageSummary(days: UsageDays, now = Date.now(), limits: PlanLimits[] = [], opts: { brief?: boolean } = {}): Promise<UsageSummary> {
    const since = now - days * 86_400_000;
    const brief = opts.brief === true;
    const interval = days === 1 ? "hour" : "day";
    const width = interval === "hour" ? 3_600_000 : 86_400_000;
    const totals = empty();
    const sources: UsageSourceRow[] = ORDER.map(source => ({ ...empty(), source, label: labels[source], sessions: 0 }));
    const sourceById: Record<UsageSource, UsageSourceRow> = { "claude-code": sources[0]!, codex: sources[1]!, plans: sources[2]!, api: sources[3]! };
    const series: UsageBucket[] = [];
    for (let at = Math.floor(since / width) * width; at <= now; at += width) series.push({ ...empty(), at, sessions: 0, sources: { "claude-code": empty(), codex: empty(), plans: empty(), api: empty() } });
    const seriesStart = series[0]!.at;
    const rows = new Map<string, UsageRow & UsageTotals>();
    const accounts = new Map<string, UsageAccountRow & UsageTotals>();
    const buckets = brief ? undefined : new Map<string, UsageDetailBucket & UsageTotals>();
    const sessions = new Map<object, Set<string>>();
    const seen = new Set<string>();
    const models = new Map<string, ModelInfo | undefined>();
    const providerNames = new Map<string, string>();
    const providerName = (provider: string) => {
        let name = providerNames.get(provider);
        if (name === undefined) providerNames.set(provider, name = getProvider(provider)?.name ?? provider);
        return name;
    };
    let approxDated = 0, approxPriced = 0;
    // Scanned until everything in the range is read: a figure for part of it would read as the whole. Each scan is
    // bounded, so another range's request isn't held up behind this one.
    const started = Date.now();
    let scan = await scanUsage(since, { deferFiles: true }), note = scan.note;
    while (scan.more && Date.now() - started < usageBounds.totalMs) { scan = await scanUsage(since, { deferFiles: true }); note ??= scan.note; }
    const scannedFiles = scan.more ? attributeUsage(since) : scan.files;
    let truncated = note ?? scan.truncated;
    const modelInfo = (provider: string, id: string): ModelInfo | undefined => {
        const key = `${provider}:${id}`;
        if (!models.has(key)) {
            // Concrete models pin historical records to their own price. An
            // alias without a recorded resolution has no historical evidence;
            // do not silently price it as today's default model.
            // A price of the tables' own first, then the catalog's list price for the model (providers/price-catalog.ts),
            // then a family's latest as a guess.
            const listed = catalogPrice(baseCli(provider), id);
            if (baseCli(provider) === "claude-code" || provider === "anthropic") {
                const known = anthropicPricing(id);
                const pricing = known && !known.estimated ? known.pricing : listed?.pricing ?? known?.pricing;
                // The catalog's price comes with its own long-prompt rates (or none), not the family's.
                const tier = listed && pricing === listed.pricing ? { pricingLong: listed.pricingLong, longContextThreshold: listed.longContextThreshold } : {};
                models.set(key, pricing ? { ...resolveModelInfo(`anthropic:${id}`), provider: "anthropic", id, pricing, ...tier, pricingEstimated: (pricing === known?.pricing && known.estimated) || undefined } : undefined);
            } else {
                const found = resolveModelInfo(`${baseCli(provider) === "codex" ? "openai" : provider}:${id}`);
                // Its long-prompt rates too, where a table has the model's price and not those.
                if (!found?.pricing) models.set(key, listed ? { ...(found ?? { provider, id }), ...listed } : found);
                else models.set(key, !found.pricingLong && listed?.pricingLong ? { ...found, pricingLong: listed.pricingLong, longContextThreshold: listed.longContextThreshold } : found);
            }
        }
        return models.get(key);
    };
    const priced = (r: UsageRecord, source: UsageSource, provider: string, id: string): UsageTotals => {
        const v = empty();
        v.inputTokens = r.usage.inputTokens;
        v.outputTokens = r.usage.outputTokens;
        v.cacheReadTokens = r.usage.cacheReadTokens ?? 0;
        v.cacheWriteTokens = r.usage.cacheWriteTokens ?? 0;
        const info = modelInfo(provider, id);
        const parts = usageCostParts(r.usage, info);
        const partsSum = parts ? parts.input + parts.output + parts.cacheRead + parts.cacheWrite + parts.webSearch : 0;
        const hasReported = typeof r.usage.cost === "number";
        const estUsd = hasReported ? r.usage.cost! : parts ? partsSum : (r.usage.webSearchRequests ?? 0) * 0.01;
        const estUnknown = hasReported ? false : !parts;
        // A plan CLI's turn saved by Cavvy has no cost of its own (its models had no price when it was saved): it's
        // priced here, as Claude Code's and Codex's own records are. One saved with a cost and a part unpriced keeps both.
        const unpriced = r.unknown && !(source === "plans" && !r.cost);
        const recorded = unpriced || (source === "api" && r.cost > 0);
        v.cost = recorded ? r.cost : estUsd;
        v.unknown = unpriced || (estUnknown && !r.cost);
        // Priced by Cavvy (now, or when the turn was saved) from a family's latest: the "~" in Usage. Not a provider's own figure.
        const guessed = ((baseCli(provider) === "claude-code" || provider === "anthropic") && info?.pricingEstimated) || (r.usage.fastMode && fastPriceGuessed(info));
        if (guessed && !unpriced && v.cost > 0 && !hasReported) v.estimated = true;
        v.planEquivalent = source === "api" ? 0 : v.cost;
        if (parts && !unpriced) {
            const scale = partsSum > 0 ? v.cost / partsSum : 0;
            v.costByType.input = parts.input * scale;
            v.costByType.output = parts.output * scale;
            v.costByType.cacheRead = parts.cacheRead * scale;
            v.costByType.cacheWrite = parts.cacheWrite * scale;
            v.cacheSavings = parts.cacheSavings;
            v.costByType.unallocated = partsSum ? parts.webSearch * scale : v.cost;
        } else v.costByType.unallocated = v.cost;
        return v;
    };
    const plans = new Map<string, boolean>();
    const plan = (provider: string) => { let v = plans.get(provider); if (v === undefined) plans.set(provider, v = onPlan(provider)); return v; };
    const countSession = (obj: object, session: string) => { let set = sessions.get(obj); if (!set) sessions.set(obj, set = new Set()); set.add(session); };
    let aggregated = 0;
    const aggregationStart = Date.now();
    outer: for (const f of scannedFiles) {
        const scopePrefix = `${f.source}\0${f.scope.length}:${f.scope}\0`;
        const isCodex = f.source === "codex";
        const isApi = f.source === "api";
        for (const r of f.records) {
            if (aggregated && aggregated % 2000 === 0) await new Promise<void>(resolve => setImmediate(resolve));
            if (aggregated++ % 1000 === 0 && Date.now() - aggregationStart > 4000) { truncated ??= "Aggregating the sessions took too long; some usage is left out."; break outer; }
            if (r.at < since || r.at > now) continue;
            // By the folder read (scope), not the account: one thread can be under two accounts sharing it (#428).
            const session = `${scopePrefix}${r.session}`;
            if (r.dedupe) {
                const codexSess = isCodex ? r.session : "";
                const key = `${scopePrefix}${codexSess.length}:${codexSess}\0${r.dedupe}`;
                if (seen.has(key)) continue;
                seen.add(key);
            }
            const colon = r.model.indexOf(":");
            const provider = colon > 0 ? r.model.slice(0, colon) : "unknown";
            const id = colon > 0 ? r.model.slice(colon + 1) : r.model;
            // Saved by Cavvy for a CLI that runs on a plan: that plan's usage, not a key's.
            const group: UsageSource = isApi && plan(provider) ? "plans" : f.source;
            const source = sourceById[group];
            const val = priced(r, group, provider, id);
            // No price exists for it: its own row says "No price", and nothing else is marked as missing one.
            const unlisted = val.unknown && baseCli(provider) === "codex" && UNLISTED.has(id);
            const quiet = unlisted ? { ...val, unknown: false } : val;
            let row = rows.get(r.model);
            if (!row) rows.set(r.model, row = { ...empty(), provider, providerName: providerName(provider), model: id, plan: group !== "api", sessions: 0, ...(unlisted ? { unlisted: true } : {}) });
            const accountKey = `${group}\0${f.account.length}:${f.account}\0${r.model}`;
            let account = accounts.get(accountKey);
            if (!account) accounts.set(accountKey, account = { ...empty(), provider, providerName: providerName(provider), model: id, plan: group !== "api", sessions: 0, source: group, accountId: f.account });
            const at = Math.floor(r.at / width) * width;
            const period = series[Math.round((at - seriesStart) / width)]!;
            const periodSource = period.sources[group];
            add(totals, quiet); countSession(totals, session);
            add(row, val); countSession(row, session);
            add(account, quiet); countSession(account, session);
            add(source, quiet); countSession(source, session);
            add(period, quiet); countSession(period, session);
            add(periodSource, quiet); countSession(periodSource, session);
            if (buckets) {
                const bucketKey = `${at}\0${accountKey}`;
                let detail = buckets.get(bucketKey);
                if (!detail) buckets.set(bucketKey, detail = { ...empty(), provider, providerName: providerName(provider), model: id, plan: group !== "api", sessions: 0, source: group, accountId: f.account, at });
                add(detail, quiet); countSession(detail, session);
            }
            if (r.approx) approxDated++;
            if (!isApi && (id === "default" || id === "opus" || id === "sonnet" || id === "haiku")) approxPriced++;
        }
    }
    for (const r of rows.values()) r.sessions = sessions.get(r)?.size ?? 0;
    for (const r of accounts.values()) r.sessions = sessions.get(r)?.size ?? 0;
    if (buckets) for (const r of buckets.values()) r.sessions = sessions.get(r)?.size ?? 0;
    for (const r of sources) r.sessions = sessions.get(r)?.size ?? 0;
    for (const r of series) r.sessions = sessions.get(r)?.size ?? 0;
    return { days, since, totals, rows: [...rows.values()].sort((a, b) => b.cost - a.cost), sources, accounts: [...accounts.values()], buckets: buckets ? [...buckets.values()] : [], series, interval, limits,
        sessions: sessions.get(totals)?.size ?? 0, approxDated, approxPriced, ...(truncated ? { truncated } : {}) };
}
