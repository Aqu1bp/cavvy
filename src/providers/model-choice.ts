// Model selection belongs to the session. An interactive client can still explain
// a bad --model and offer another choice. Print runs and the SDK must fail it.
import { clientFor, defaultModelFrom, lookupModel, resolveModelInfo, smallModelFor, type ProviderListing } from "./models";
import { fallbackNotice, unavailableReason } from "./model-refs";
import { getProvider } from "./registry";
import { modelRef, parseModelRef, type ModelInfo, type ProviderClient } from "./types";

export async function bindModel(ref: string, listings: ProviderListing[], lookup: "interactive" | "run" | "cached" = "interactive") {
    const parsed = parseModelRef(ref);
    if (!parsed?.id.trim()) return { error: "format" as const };
    const provider = getProvider(parsed.provider);
    if (!provider) return { error: "provider" as const, id: parsed.provider };
    let client;
    try {
        client = await clientFor(provider.id);
    } catch (e) {
        return { error: "client" as const, message: (e as Error).message };
    }
    let model = listings.find((l) => l.provider.id === provider.id)?.models.find((m) => m.id === parsed.id) ?? resolveModelInfo(ref);
    if (!model) return { error: "model" as const };
    if (!model.contextWindow && (lookup === "run" || (lookup === "interactive" && provider.kind !== "anthropic"))) {
        model = (await lookupModel(ref).catch(() => undefined)) ?? model;
    }
    return { ref, provider, client, model };
}

type Source = "explicit" | "session" | "default" | "auto";
type Missed = { ref: string; source: "session" | "default" };

/** A switch has side effects specific to the client. Only a successful switch
 * wins. A caller that requires the given model throws in take instead. */
export async function initialModel<T>(o: {
    explicit?: string;
    session?: string;
    saved?: string;
    quietDefault?: boolean;
    listings: () => ProviderListing[];
    refresh: () => Promise<ProviderListing[]>;
    take: (ref: string, source: Source) => Promise<T | undefined>;
}) {
    const tried = new Set<string>();
    let missed: Missed | undefined;
    for (const source of ["explicit", "session", "default"] as const) {
        const ref = source === "default" ? o.saved : o[source];
        if (ref === undefined || (source !== "explicit" && !ref) || tried.has(ref)) continue;
        tried.add(ref);
        const choice = await o.take(ref, source);
        if (choice !== undefined) return { choice, missed, refreshed: false };
        // The explicit error is reported directly. Older sessions that never
        // recorded a model need no warning about a default they didn't use.
        if (source === "session" || (source === "default" && !o.quietDefault)) missed ??= { ref, source };
    }
    const cached = defaultModelFrom(o.listings());
    const pick = cached ?? defaultModelFrom(await o.refresh());
    const choice = pick && (await o.take(modelRef(pick), "auto"));
    return { choice, missed, refreshed: !cached };
}

export async function startupNotice(missed: Missed, model: ModelInfo) {
    const why = (await unavailableReason(missed.ref)) ??
        (missed.source === "session" ? "The model this session used isn't available" : "The default model isn't available");
    return fallbackNotice(why, model);
}

export interface ModelTarget {
    client: ProviderClient;
    model: ModelInfo;
}

/** A specific model for a helper or subagent. Never pair another provider's
 * model with this client when the configured model is gone. */
export async function resolveTarget(ref?: string): Promise<ModelTarget | undefined> {
    const model = ref ? resolveModelInfo(ref) : undefined;
    if (!model) return undefined;
    try {
        return { model, client: await clientFor(model.provider) };
    } catch {
        return undefined;
    }
}

/** Configured helper, then a small model on the same provider, then the session's own. */
export async function smallTarget(main: ModelTarget, ref: string | undefined, listings: ProviderListing[]): Promise<ModelTarget> {
    if (ref) {
        const target = await resolveTarget(ref);
        if (target) return target;
    }
    return { model: smallModelFor(main.model.provider, listings) ?? main.model, client: main.client };
}
