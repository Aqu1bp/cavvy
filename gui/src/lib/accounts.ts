import { validAccountName } from "../../../src/providers/account-names";
import type { AccountInfo, AgentInstanceInfo, ProviderInfo } from "@shared/protocol";

export const nameError = (name: string) => validAccountName(name) ? undefined : "Use 1–64 plain characters, starting with a letter or number, without '..'.";
/** The CLIs report plans in lower case ("max", "plus"). */
export const planLabel = (plan?: string) => plan ? plan.charAt(0).toUpperCase() + plan.slice(1) : undefined;
/** What's wrong with an account, if anything: signed in says nothing. */
export const accountStatus = (a: AccountInfo) => accountProblem(a) ?? (a.signedIn === undefined ? "Status not checked" : undefined);

export const isDefaultAccount = (p: ProviderInfo, a: AccountInfo) => a.id === (p.agentCli?.defaultAccount ?? "default");
export function mainAccount(p: ProviderInfo) {
    const accounts = p.agentCli?.accounts;
    return accounts?.find((a) => isDefaultAccount(p, a)) ?? accounts?.[0];
}

/** An unchecked status is omitted on the single-account provider row. */
export function accountProblem(a?: AccountInfo) {
    return a?.invalid ? "Unavailable" : a?.signedIn === false ? "Not signed in" : undefined;
}

export const instanceMeta = (i: AgentInstanceInfo) => [i.env.length ? (i.env.length === 1 ? "1 variable" : `${i.env.length} variables`) : "", i.models?.length ? (i.models.length === 1 ? "1 more model" : `${i.models.length} more models`) : ""].filter(Boolean).join(" · ");
