// Turning on a coding agent the user is signed in to, from Settings or a server's new-session card: loaded with those.

import type { ProviderInfo } from "@shared/protocol";
import { refreshModels, refreshProviders, refreshSettings } from "./events";
import { reportError, toast } from "./toasts";
import { rpc } from "./app";

/**
 * Use the user's own plan through their installed Claude Code or Codex. The
 * CLI is asked whether it's signed in; signing in is the CLI's own business.
 *
 * Turns on a CLI the user is signed in to. True once it's connected. `failed`: where a failure to connect goes, when
 * something on screen shows it (Settings' provider row) rather than an error card.
 */
export async function connectCli(pr: ProviderInfo, failed: (e: unknown) => void = reportError): Promise<boolean> {
    let r: Awaited<ReturnType<typeof rpc.call<"providers.connectCli">>>;
    try {
        r = await rpc.call("providers.connectCli", { provider: pr.id });
    } catch (e) {
        failed(e);
        return false;
    }
    // "Using your Claude subscription", under 8 words: which account it's signed in to shows in Settings → Providers.
    toast(`Using your ${pr.agentCli?.plan ?? pr.name}`, "success");
    if (r.warning) toast(r.warning, "warn");
    await Promise.all([refreshProviders(), refreshModels(), refreshSettings()]).catch(reportError);
    return true;
}
