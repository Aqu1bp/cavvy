// The ways to connect a model in a window on a server that has none, in the new session's card (Home.tsx; put there
// by Servers.tsx mountConnect): a plan a coding agent there is signed in with is one click, a key is in Settings.
// This computer's own are a screen of their own (Setup.tsx).

import { For } from "solid-js";
import { KeyRound } from "lucide-solid";
import type { ProviderInfo } from "@shared/protocol";
import { app, reportError } from "../state/app";
import { providerBusy } from "../state/provider-keys";
import { windowProviders } from "../state/providers-at";
import { connectCli } from "../state/connect";
import { setSettingsTab } from "../state/ui";
import { ProviderIcon } from "./ui/ProviderIcon";

const planName = (p: ProviderInfo) => (p.agentCli?.plan ?? p.name).replace(/\s+(subscription|plan|account)$/i, "");

export function ServerConnect() {
    return (
        <>
            <For each={app.providers.filter((p) => p.agentCli?.installed && !p.configured)}>
                {(pr) => (
                    <button
                        class="btn btn-sm"
                        title={`Use your ${pr.agentCli!.plan}`}
                        disabled={providerBusy(windowProviders, pr.id)}
                        onClick={() => connectCli(windowProviders, pr).catch(reportError)}
                    >
                        <ProviderIcon id={pr.id} name={pr.name} size={14} />
                        {planName(pr)}
                    </button>
                )}
            </For>
            <button class="btn btn-sm" title="Anthropic, OpenAI, Gemini and more" onClick={() => setSettingsTab("providers")}>
                <KeyRound size={14} />
                API key
            </button>
        </>
    );
}
