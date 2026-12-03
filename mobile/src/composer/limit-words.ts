// Plan limits before a turn starts, as the desktop says them (gui/src/components/ComposerMeter.tsx's Home pill,
// gui/src/components/ModelPicker.tsx's badges): a new session's pill for the model chosen, a provider's badge for its
// account in the model sheet, and a model's "limit" where a limit stops it.

import { planLimitKey, type ModelSummary, type PlanLimits, type ProviderInfo } from "@shared/protocol";
import { limitBadge, limitFor, limitName, meterOf, nearLimit, planTitle, resolvedOn, type Meter } from "../../../gui/src/lib/limits";

/** The account a provider's turns go on: the session's own, else the CLI's default. */
export function accountFor(provider: string, providers: readonly ProviderInfo[] | undefined, own?: Record<string, string>): string {
    return own?.[provider] ?? providers?.find((x) => x.id === provider)?.agentCli?.defaultAccount ?? "default";
}

/** The meter of a provider's account, as its machine last reported it. */
export function meterFor(limits: readonly PlanLimits[] | undefined, provider: string, accountId: string, now: number): Meter | undefined {
    return meterOf(limits?.find((l) => planLimitKey(l.provider, l.accountId) === planLimitKey(provider, accountId)), now);
}

/** A model as a limit covers it: by the one its CLI served (`served`, the session's own), else what it was listed as there. */
export const limitModel = (m: Pick<ModelSummary, "provider" | "id" | "resolvedModel" | "resolvedFor">, accountId: string, served?: string) => ({ id: m.id, resolved: served ?? resolvedOn(m, accountId, {}) });

export interface Pill {
    text: string;
    tone: "warn" | "danger" | "fg3";
    /** What a screen reader says: whose plan, and when it resets. */
    label: string;
}

/**
 * A new session's pill (Home's on the desktop): the chosen model's limit reached ("Weekly limit reached"), else its
 * fullest window from 80% ("94% of weekly limit"); nothing below that.
 */
export function homePill(meter: Meter | undefined, model: { id: string; resolved?: string } | undefined, cli: ProviderInfo | undefined, accountId: string): Pill | undefined {
    const name = planTitle(cli, accountId, "Plan").title;
    const stop = limitFor(meter, model);
    if (stop) {
        const words = `${stop.window ? `${limitName(stop.window)} limit reached` : "Limit reached"}${stop.credits ? ", using credits" : ""}${stop.resets ? `, resets ${stop.resets}` : ""}`;
        return { text: `${stop.window ? limitName(stop.window) : "Plan"} limit reached`, tone: "warn", label: `${name}: ${words}` };
    }
    const n = nearLimit(meter, model);
    if (!n) return undefined;
    return { text: `${n.pct}% of ${n.window ?? "plan"} limit`, tone: n.pct >= 90 ? "danger" : n.pct >= 70 ? "warn" : "fg3", label: `${name}: ${n.pct}% of ${n.window ?? "plan"} limit${n.resets ? `, resets ${n.resets}` : ""}` };
}

/** A provider's badge in the model sheet, for its account: "94%", or "limit" once reached; nothing under 80%. */
export function accountBadge(meter: Meter | undefined): { text: string; reached: boolean } | undefined {
    const n = nearLimit(meter);
    return n && { text: limitBadge(n, false), reached: n.reached };
}

/**
 * A model's row in the model sheet: what stops it, in words (its "limit" tag's spoken label). A model's own limit
 * (Fable's) always; the plan's only where the provider's badge isn't beside it (`mixed`: Favorites, a search).
 */
export function modelStop(meter: Meter | undefined, model: { id: string; resolved?: string }, mixed: boolean): string | undefined {
    const stop = limitFor(meter, model);
    if (!stop || (!stop.window?.scope && !mixed)) return undefined;
    const name = stop.window ? `${limitName(stop.window)} limit` : "Limit";
    return `${name} reached${stop.resets ? `, resets ${stop.resets}` : ""}`;
}
