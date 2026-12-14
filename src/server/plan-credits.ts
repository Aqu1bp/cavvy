import type { AccountInfo, PlanLimits } from "./protocol";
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
