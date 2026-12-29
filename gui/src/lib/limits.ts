import { fromWireLimits } from "@shared/timeline";
import type { Rpc } from "./rpc";

// The graphical clients use the same account, model and reset rules as the terminal.
export * from "../../../src/backends/limit-meter";
export { resetLabel, untilText as until, resetsBrief } from "../../../src/backends/limit-time";
export { planTitle, STALE_MS } from "@shared/plan-meter";

/** Servers write null for a missing percentage or reset time. Restore the same fields on every connection. */
export async function readPlanLimits(link: Rpc) {
    return (await link.call("limits.get", {})).map(fromWireLimits);
}
