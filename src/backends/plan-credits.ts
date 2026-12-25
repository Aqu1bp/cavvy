import type { AccountInfo, PlanLimits } from "../server/protocol";
import { STALE_MS } from "./plan-meter";

const credits = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

export function creditLabel(l: PlanLimits | undefined): string | undefined {
    const amount = l?.creditBalance?.amount;
    if (!amount) return;
    if (amount === "unlimited") return "Unlimited credits";
    const shown = credits.format(Number(amount));
    if (shown === "0" && Number(amount) > 0) return "<0.01 credits remaining";
    return `${shown} ${shown === "1" ? "credit" : "credits"} remaining`;
}

/** Providers has no "as of" timestamp. Only show a recent balance for a signed-in plan. */
export function providerCredits(a: AccountInfo | undefined, plan: PlanLimits | undefined, now: number) {
    if (!a?.signedIn || a.invalid || a.apiKey || !plan?.creditBalance || now - plan.creditBalance.at > STALE_MS) return;
    return creditLabel(plan);
}

/**
 * A reached limit that turns go on past, using credits: the plan's credits
 * carry them, and no reached window (`reachedNow`, by index: the meter's own
 * view of which still are) is another limit's that has none.
 */
export function usingCredits(l: PlanLimits, reached: boolean, reachedNow: (i: number) => boolean = (i) => Boolean(l.windows[i]?.reached)): boolean {
    // A window of some models (Fable's: scope) says only for those models (plan-meter.ts).
    return reached && l.credits === true && !l.windows.some((w, i) => w.credits === false && !w.scope && reachedNow(i));
}
