// What the Usage page (Settings, components/UsageView.tsx) decides: how a cost reads, how each account is named and
// described, which models have no price, the footnote, and what a plan's limit row says. Plain functions of the
// server's summary and limits, so any front end shows the same page.

import type { PlanLimits, ProviderInfo, UsageRow, UsageSource, UsageSummary, UsageTotals } from "@shared/protocol";
import { meterOf, planTitle, resetsBrief, windowTone, type MeterWindow, type PlanTone } from "./limits";
import { windowRow } from "./rail-plans";
import { plural, tokens } from "./format";
import { usd } from "./usage-limits";
import { processed, SOURCES, type AccountTotal } from "./usage";

export type Metric = "cost" | "tokens";

/** Each source as the page names it. */
export const SOURCE_NAMES: Record<UsageSource, string> = { "claude-code": "Claude Code", codex: "Codex", plans: "Other plans", api: "API" };

/** Counted by provider, not by account: a key's usage, and a plan CLI's that Cavvy recorded itself. */
export const byProvider = (s: UsageSource) => s === "api" || s === "plans";

export const amount = (r: Pick<UsageTotals, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens" | "cost">, m: Metric) => (m === "tokens" ? processed(r) : r.cost);

/** A cost as a figure: "$X+" when part of it had no price, "—" when none did, "~$X" when part is at a guessed price. Never "$0" for unpriced usage. */
export const costFigure = (r: { cost: number; unknown: boolean; estimated?: boolean }) => (r.unknown && !r.cost ? "—" : `${r.estimated ? "~" : ""}${usd(r.cost)}${r.unknown ? "+" : ""}`);

/** The figure for the shown measure: tokens, or the cost as `costFigure` reads it. */
export const figure = (r: Parameters<typeof amount>[0] & { unknown: boolean }, m: Metric) => (m === "tokens" ? tokens(processed(r)) : costFigure(r));

/** The models used that have no price yet, each once. Not one that has no price to find (`unlisted`): its row says so, and there's nothing to wait for. */
export const unpricedModels = (rows: readonly Pick<UsageRow, "model" | "unknown" | "unlisted">[]) => [...new Set(rows.filter((r) => r.unknown && !r.unlisted).map((r) => r.model))];

/** Cost, and nothing used has a price: there's no figure, split or chart to draw, so the page says that once. */
export const noCostToShow = (totals: Pick<UsageTotals, "cost" | "unknown">, m: Metric) => m === "cost" && totals.cost === 0 && totals.unknown;

/**
 * The line under the page, a sentence at a time (joined, the line): costs are at list prices, then what's left out,
 * guessed or approximate. Each but the first starts with its space.
 */
export function usageFootnote(s: Pick<UsageSummary, "totals" | "approxDated" | "approxPriced">): string[] {
    return [
        "Costs are at API list prices, not what a plan bills.",
        s.totals.unknown ? " Costs leave out unpriced usage; the Tokens view includes it." : "",
        s.totals.estimated ? " ~ marks a guessed price." : "",
        s.approxDated ? ` Times are approximate for ${plural(s.approxDated, "older record")}.` : "",
        s.approxPriced ? ` ${plural(s.approxPriced, "record")} may be unpriced.` : "",
    ].filter(Boolean);
}

/**
 * An account's name: a key's or a plan's by its provider; a CLI account's as the summary names it (another machine's),
 * else as the CLI's settings do (`account`), else "Default" or its id.
 */
export function accountName(a: Pick<AccountTotal, "source" | "providerName" | "accountId">, names: Record<string, string> | undefined, account: { name: string } | undefined): string {
    return byProvider(a.source) ? a.providerName : names?.[`${a.source}:${a.accountId}`] ?? account?.name ?? (a.accountId === "default" ? "Default" : a.accountId);
}

/** What a key or a plan's line says under its name; undefined for a CLI account, which `accountPlanLine` describes. */
export function accountKind(s: UsageSource): string | undefined {
    if (s === "api") return "API key";
    if (s === "plans") return "Plan";
    return undefined;
}

/**
 * A CLI account's line: its plan, and its plan's own weekly window (not a model's, as Weekly Fable). Not for the
 * accounts counted in a window on a server: they're this computer's, and the window's plan and limits aren't theirs.
 */
export function accountPlanLine(cli: ProviderInfo | undefined, accountId: string, limits: PlanLimits | undefined, now: number): string {
    const weekly = meterOf(limits, now)?.windows.find((w) => !w.scope && /week/i.test(w.label));
    return [planTitle(cli, accountId).plan, weekly?.reset ? `weekly limit reset ${weekly.reset}` : weekly?.pct !== undefined ? `weekly limit ${weekly.pct}% used` : undefined].filter(Boolean).join(", ");
}

/** How a source's card counts what it lists: keys, plans or accounts. */
export const accountCountLabel = (s: UsageSource, n: number) => (s === "api" ? plural(n, "key") : s === "plans" ? plural(n, "plan") : plural(n, "account"));

/** By account is worth showing when a CLI has two accounts, or one that is another machine's (`<id>@<server>`, its row says where). */
export const showAccounts = (accounts: readonly Pick<AccountTotal, "source" | "accountId">[]) =>
    SOURCES.some((s) => !byProvider(s) && accounts.filter((a) => a.source === s).length > 1) || accounts.some((a) => !byProvider(a.source) && a.accountId.includes("@"));

/** How full a window's bar is: all of it at its limit, else its share. */
export const barShare = (w: Pick<MeterWindow, "pct" | "reached">) => (w.reached ? 100 : Math.max(0, Math.min(100, w.pct ?? 0)));

/** The heading a limit row starts (a group of models' windows: Antigravity's), when it isn't the row before's. */
export const limitGroup = (w: MeterWindow, before: MeterWindow | undefined) => {
    const group = windowRow(w).group;
    return group && group !== windowRow(before ?? { label: "" }).group ? group : undefined;
};

/** A limit row's percent column: the share, "Full" at its limit with none said, "—" with nothing known; empty once it has reset since. */
export const limitPercent = (w: Pick<MeterWindow, "pct" | "reached" | "reset">) => (w.reset ? "" : w.pct !== undefined ? `${w.pct}%` : w.reached ? "Full" : "—");

/** A limit row's reset column: when it reset, or when it resets (without how long until then). */
export const limitReset = (w: Pick<MeterWindow, "reset" | "resets">) => (w.reset ? `Reset ${w.reset}` : w.resets ? `Resets ${resetsBrief(w.resets)}` : "");

/** A limit row's bar, 0–100: full at its limit, whatever share the CLI last gave; empty once it has reset, as usage started again then. */
export const limitBar = (w: Pick<MeterWindow, "pct" | "reached" | "reset">) => (w.reset ? 0 : barShare(w));

export interface LimitRow {
    /** A group's heading, before its first row. */
    group?: string;
    label: string;
    tone: PlanTone;
    percent: string;
    reset: string;
    bar: number;
}

/** A plan's windows as the Usage page's rows, for a front end that takes them in one go. */
export const limitRows = (windows: readonly MeterWindow[]): LimitRow[] =>
    windows.map((w, i) => {
        const group = limitGroup(w, windows[i - 1]);
        return { ...(group ? { group } : {}), label: windowRow(w).label, tone: windowTone(w), percent: limitPercent(w), reset: limitReset(w), bar: limitBar(w) };
    });
