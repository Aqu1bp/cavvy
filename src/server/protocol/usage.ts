// What was used, and what it cost.
import type { PlanLimits, ServedModel } from "./accounts";

/** The ranges the Usage view offers, in days. */
export const USAGE_DAYS = [1, 7, 30, 90] as const;

export type UsageDays = (typeof USAGE_DAYS)[number];

/** Tokens and cost of one provider's model over the range. */
export interface UsageRow {
    provider: string;
    providerName: string;
    /** The model id within the provider. */
    model: string;
    /** On a subscription (an agent CLI on its plan): the cost is what the API would have charged. */
    plan: boolean;
    /**
     * Its maker doesn't sell it by the token (Codex's own reviewer), so there is no price to find for it: its row says
     * so, and it isn't among the models whose price is still to come.
     */
    unlisted?: boolean;
    sessions: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    /** USD, estimated from list prices (or as the provider reported it); the known part only. */
    cost: number;
    /** API-equivalent USD for usage covered by a plan (included in cost). */
    planEquivalent: number;
    /** Some of it had no known price: cost leaves that out (it isn't free). */
    unknown: boolean;
    /** UsageTotals.estimated. */
    estimated?: boolean;
}

/** Whose usage: Claude Code's or Codex's own records, another sign-in CLI on its plan ("plans": Antigravity, Grok, OpenCode), or a key's. */
export type UsageSource = "claude-code" | "codex" | "plans" | "api";

export interface UsageCostTypes { input: number; cacheRead: number; cacheWrite: number; output: number; unallocated: number }

export interface UsageTotals {
    inputTokens: number; outputTokens: number; cacheReadTokens: number; cacheWriteTokens: number;
    cost: number; planEquivalent: number; unknown: boolean;
    /** Part of the cost is at an estimated price: a newer model, priced from a public list nobody has checked or like its family's latest. */
    estimated?: boolean;
    costByType: UsageCostTypes; cacheSavings: number;
}

export interface UsageSourceRow extends UsageTotals { source: UsageSource; label: string; sessions: number }

export interface UsageBucket extends UsageTotals {
    at: number; sessions: number;
    sources: Record<UsageSource, UsageTotals>;
}

export interface UsageAccountRow extends UsageRow { source: UsageSource; accountId: string }

/** Sparse detail for source/provider/model/account within each UTC hour or day. */
export interface UsageDetailBucket extends UsageAccountRow { at: number }

export interface UsageSummary {
    days: UsageDays;
    /** Start of the range (ms). */
    since: number;
    rows: UsageRow[];
    /** The rows added up (sessions apart: one can use several models). */
    totals: UsageTotals;
    sources: UsageSourceRow[];
    accounts: UsageAccountRow[];
    interval: "hour" | "day";
    series: UsageBucket[];
    buckets: UsageDetailBucket[];
    /** Existing #26 reports; also available via limits.get. */
    limits: PlanLimits[];
    /** Sessions with any usage in the range. */
    sessions: number;
    /** Records from before usage was dated, placed at their session's last activity. */
    approxDated: number;
    /** Legacy alias-only records lacking a recorded historical concrete model; may be unpriced. */
    approxPriced?: number;
    /** Why not everything was read (too many sessions, too much to read in time). */
    truncated?: string;
    /** Who each CLI account is signed in as, where its CLI has said (`source:accountId` to an email): the same one on two machines is one account. */
    who?: Record<string, string>;
    /** What each CLI account is shown as, where it isn't one the window can name itself (`source:accountId` to a name): one the user added, or another machine's ("Work on box"). */
    names?: Record<string, string>;
    /** Servers whose usage isn't in this: not connected, or no answer. The rest of the user's machines are counted (usage-machines.ts). */
    uncounted?: string[];
    /** Servers still being asked: this is this computer's own so far. Asked again with `rest`, theirs are added. */
    waiting?: string[];
}

export interface UsageMethods {
    /** The agent CLIs' plan limits known so far: the last ones saved before the server started, then any newer report. */
    "limits.get": { params: Record<string, never>; result: PlanLimits[] };
    /** The model each alias was last served as, by CLI and account (ServedModel). */
    "served.get": { params: Record<string, never>; result: ServedModel[] };
    /**
     * Asks the CLIs where these plans stand now (all turned on, without `plans`), and what plan each account is on;
     * what's new comes as `limits` events (a plan's name, as `models.changed`). `force`: also those just reported or asked.
     */
    "limits.refresh": { params: { plans?: { provider: string; accountId?: string }[]; force?: boolean }; result: null };
    /** Tokens and cost per provider and model, from the session transcripts. */
    /** `brief`: without `buckets`, for another machine adding this one's to its own. */
    "usage.summary": { params: { days: UsageDays; brief?: boolean; /** This computer's own at once if its servers are slow (UsageSummary.waiting), for a window that then asks for the rest. */ first?: boolean; /** This machine's own, without its servers': a phone asks each itself. */ alone?: boolean; /** The rest of the summary just asked for: with the servers it was waiting for. */ rest?: boolean }; result: UsageSummary };
}
