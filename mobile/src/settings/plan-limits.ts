// A machine's plan limits as the phone keeps them: read back from the wire as
// the desktop does (fromWireLimits: a field the server sent as null is unset
// again, so a restored limit doesn't read "null%" or as reset), and the line
// each plan gets under its machine in Settings, the desktop rail's (railFoot).

import { planLimitKey, type PlanLimits, type ProviderInfo } from "@shared/protocol";
import { fromWireLimits } from "@shared/timeline";
import { railFoot, type RailPlan } from "../../../gui/src/lib/rail-plans";

/** A `limits.get` answer, read back. */
export const wireLimits = (list: readonly PlanLimits[]): PlanLimits[] => list.map(fromWireLimits);

/** `list` with one plan's report (a `limits` event) in place of the one it had. */
export function withLimit(list: readonly PlanLimits[] | undefined, one: PlanLimits): PlanLimits[] {
    const l = fromWireLimits(one);
    const k = planLimitKey(l.provider, l.accountId);
    return [...(list ?? []).filter((x) => planLimitKey(x.provider, x.accountId) !== k), l];
}

/** The plans to show under a machine: the rail's, those that have reported (one that hasn't says nothing there yet). */
export function machinePlans(list: readonly PlanLimits[], providers: readonly ProviderInfo[], now: number): RailPlan[] {
    const limits = Object.fromEntries(list.map((l) => [planLimitKey(l.provider, l.accountId), l]));
    return railFoot({ limits, providers, now }).filter((p) => p.windows.length > 0 || p.reached);
}
