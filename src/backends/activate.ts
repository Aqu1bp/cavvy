import { getProvider, saveAgentConfig } from "../providers/registry";
import { forgetClient } from "../providers/models";
import type { AgentCliStatus } from "./index";

/** Decide only after a CLI check finishes. Esc can dismiss the terminal's check before its answer arrives.
 * On a server, explicit login needs a sign-in even if the CLI can run its free models without one. */
export function cliActivation(id: string, status: AgentCliStatus, goal: "use" | "login" = "use") {
    const def = getProvider(id);
    if (def?.auth !== "cli") return { code: "cli_failed", message: `${id} is no longer available.` } as const;
    if (!status.installed) return { code: "not_installed" } as const;
    if (status.problem) return { code: "cli_failed", message: status.problem } as const;
    if (!status.signedIn || (goal === "login" && status.free)) return { code: "not_signed_in" } as const;
    return {
        code: "ready" as const,
        warning: status.apiKey ? `${def.name} is signed in with an API key, so usage is billed to that key, not a subscription.` : undefined,
        enable() {
            // An instance already has a setup. Saving an empty one would recreate it after removal.
            if (!def.instanceOf) saveAgentConfig(id);
            forgetClient(id);
        },
    };
}
