// A click through the refresh of the machine that supplied the row. The
// caller decides where a refused request belongs, including offering sign-in.
import type { ProviderInfo } from "@shared/protocol";
import { reportError, toast } from "./app";
import { changeProvider, type KeyStore } from "./provider-keys";

export async function connectCli(at: KeyStore, pr: ProviderInfo, options: { quiet?: boolean; where?: string } = {}) {
    const { id, name, agentCli } = pr;
    if (!agentCli || pr.configured) return;
    const plan = agentCli.plan ?? name;
    return changeProvider(at, id, async () => {
        const result = await at.link.call("providers.connectCli", { provider: id });
        if (!options.quiet) toast(`Using your ${plan}${options.where ? ` on ${options.where}` : ""}`, "success");
        // Even in Setup and the grid, a key may be billed instead of a plan.
        if (result.warning) toast(result.warning, "warn");
        await at.changed().catch(reportError);
        return true;
    });
}
