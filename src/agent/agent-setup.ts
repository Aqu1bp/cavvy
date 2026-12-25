// What every session's agent is set up with, wherever it runs: the terminal app, a window's session, a -p run.

import type { Settings } from "../config/settings";
import type { Tool } from "../tools/types";
import type { Helpers } from "./agent";
import { offered, BUILTIN_TOOLS } from "../tools/index";
import { availableSearchBackend, formatHits, searchWeb } from "../tools/web-tools";
import { clientFor, resolveModelInfo } from "../providers/models";
import { getProvider, isAnthropicItself } from "../providers/registry";
import { parseModelRef } from "../providers/types";

/** Whether the provider searches the web itself for its models (Anthropic's own API), with this setting: no WebSearch tool then. */
export function searchesNatively(provider: string | undefined, settings: Settings): boolean {
    const def = provider === undefined ? undefined : getProvider(provider);
    const pref = settings.webSearch ?? "auto";
    return def?.kind === "anthropic" && isAnthropicItself(def) && (pref === "auto" || pref === "anthropic");
}

/** The built-in tools a session on `provider` is offered, and `skill`, the one that runs the folder's skills. */
export function builtinTools(provider: string | undefined, settings: Settings, skill: Tool<any> | undefined): Tool<any>[] {
    const search = settings.webSearch !== "off" && !searchesNatively(provider, settings);
    return [...BUILTIN_TOOLS.filter((t) => (search || t.name !== "WebSearch") && offered(t, settings)), ...(skill ? [skill] : [])];
}

/** `ask`: how this session asks a model something once (OneShot, or a -p run's own). */
export function agentHelpers(settings: () => Settings, ask: Pick<Helpers, "complete" | "sample">): Helpers {
    return {
        ...ask,
        async webSearch(query, signal) {
            const backend = await availableSearchBackend(settings().webSearch);
            if (!backend) throw new Error("Web search is turned off (settings.webSearch = off)");
            return formatHits(query, await searchWeb(query, backend, signal));
        },
        async resolveModel(ref) {
            const p = parseModelRef(ref);
            if (!p) return undefined;
            try {
                const client = await clientFor(p.provider);
                const model = resolveModelInfo(ref);
                return model ? { model, client } : undefined;
            } catch {
                return undefined;
            }
        },
    };
}
