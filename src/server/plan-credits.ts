import type { AccountInfo, PlanLimits } from "./protocol";
import { planNow, STALE_MS } from "./plan-meter";

const credits = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

export function creditLabel(l: PlanLimits | undefined): string | undefined {
    const amount = l?.creditBalance?.amount;
    if (!amount) return;
    if (amount === "unlimited") return "Unlimited credits";
    const shown = credits.format(Number(amount));
    if (shown === "0" && Number(amount) > 0) return "<0.01 credits remaining";
    return `${shown} ${shown === "1" ? "credit" : "credits"} remaining`;
}

/** Providers has no "as of" timestamp. Only show recent figures for a signed-in plan. */
export function providerCredits(a: AccountInfo | undefined, plan: PlanLimits | undefined, now: number) {
    if (!a?.signedIn || a.invalid || a.apiKey || !plan) return;
    const balance = plan.creditBalance && now - plan.creditBalance.at <= STALE_MS ? creditLabel(plan) : undefined;
    const using = now - plan.at <= STALE_MS && planNow(plan, now)?.usingCredits === true;
    if (balance || using) return { balance, using };
}
