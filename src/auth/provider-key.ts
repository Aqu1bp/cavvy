// Provider credentials in /login, cavvy auth and the server. The caller owns the prompts and
// refreshes its sessions. Only a provider that uses an API key gets the pasted value.
import { turnOffAgent } from "../providers/agent-env";
import { forgetClient } from "../providers/models";
import { allProviders, getProvider, readAgentConfig, removeVertexConfig, resolveBaseUrl, SEARCH_PROVIDERS, type ProviderDef } from "../providers/registry";
import { maskKey, redact } from "../util/redact";
import { getKey, removeKey, setKey, type KeySource } from "./credentials";
import { detectKeyProvider, validateKey, type KeyGuess, type ValidationResult } from "./detect";

export class ProviderKeyError extends Error {
    constructor(message: string, readonly code?: "ambiguous" | "invalid") {
        super(message);
    }
}

export function keyProblem(input: string): string | undefined {
    const value = input.trim();
    if (!value) return "Paste a key first.";
    if (/\s/.test(value)) return "That doesn't look like a single key.";
}

/** Check explicit choices before prompting, then check again when the user submits. */
export function keyTarget(id: string, custom = false) {
    const def = getProvider(id);
    const search = SEARCH_PROVIDERS.find((s) => s.id === id);
    if (!def && !search) {
        const known = [...allProviders(), ...SEARCH_PROVIDERS].map((p) => p.id).join(", ");
        throw new ProviderKeyError(`Unknown provider "${id}". Known: ${known}${custom ? ', or "custom"' : ""}.`);
    }
    if (def && (def.auth || !def.requiresKey)) throw new ProviderKeyError(`${def.name} doesn't use an API key.`, "invalid");
    return { name: def?.name ?? search!.name, keyUrl: def?.keyUrl ?? search?.keyUrl, def };
}

interface KeyPrompts {
    choose?(options: KeyGuess[], masked: string): Promise<string | undefined>;
    /** May wrap the check in a progress dialog. Undefined means cancelled. */
    checking?(provider: ProviderDef, check: (signal?: AbortSignal) => Promise<ValidationResult>): Promise<ValidationResult | undefined>;
    confirmUnverified?(reason: string): Promise<boolean>;
}

interface SavedKey {
    provider: string;
    name: string;
    masked: string;
    source: KeySource;
    warning?: string;
    overriddenBy?: string;
    search: boolean;
}

/** A custom provider can be created with an optional key, without an existing models endpoint. */
export async function storeProviderKey(id: string, value: string) {
    const source = await setKey(id, value);
    forgetClient(id);
    return source;
}

export function addProviderKey(id: string | undefined, input: string): Promise<SavedKey>;
export function addProviderKey(id: string | undefined, input: string, prompts: KeyPrompts): Promise<SavedKey | undefined>;
export async function addProviderKey(id: string | undefined, input: string, prompts: KeyPrompts = {}): Promise<SavedKey | undefined> {
    const problem = keyProblem(input);
    if (problem) throw new ProviderKeyError(problem);
    const value = input.trim();
    const masked = maskKey(value);
    let provider = id?.toLowerCase();
    if (!provider) {
        const guesses = detectKeyProvider(value);
        if (guesses.length === 1) provider = guesses[0]!.id;
        else if (prompts.choose) {
            provider = await prompts.choose(guesses, masked);
            if (!provider) return;
        } else {
            const why = guesses.length ? `The key could belong to ${guesses.map((g) => g.name).join(" or ")}` : "Couldn't tell which provider this key is for";
            throw new ProviderKeyError(`${why}. Pick the provider.`, "ambiguous");
        }
    }
    const { def, name } = keyTarget(provider);
    let warning: string | undefined;
    if (def) {
        const base = resolveBaseUrl(def);
        const check = (signal?: AbortSignal) => validateKey(def, value, signal);
        const result = prompts.checking ? await prompts.checking(def, check) : await check();
        if (!result) return;
        if (!result.ok) {
            const reason = redact(result.reason);
            if (result.definitive) throw new ProviderKeyError(`${name} rejected the key (${reason}). Nothing was saved.`);
            if (prompts.confirmUnverified) {
                if (!await prompts.confirmUnverified(reason)) return;
            } else warning = `Couldn't verify the key (${reason}). Saved anyway.`;
        }
        // The check and any confirmation can outlive a change to the custom provider.
        const now = getProvider(provider);
        if (!now?.requiresKey || now.auth || now.kind !== def.kind || resolveBaseUrl(now) !== base) {
            throw new ProviderKeyError(`${name} changed while the key was checked. Nothing was saved.`, "invalid");
        }
    }
    const source = await storeProviderKey(provider, value);
    const effective = await getKey(provider);
    const overriddenBy = effective?.source === "env" ? effective.envVar : undefined;
    return { provider, name, masked, source, overriddenBy, warning, search: !def };
}

/** Sign-ins belong to the CLI or gcloud. Turning off access in Cavvy leaves their login alone. */
export async function removeProviderAccess(id: string) {
    const auth = getProvider(id)?.auth;
    let removed: boolean;
    if (auth === "cli") {
        if (readAgentConfig(id)?.accounts?.length) throw new ProviderKeyError("Remove named accounts before turning off this CLI", "invalid");
        removed = await turnOffAgent(id);
    } else if (auth === "gcloud") {
        removed = removeVertexConfig();
    } else {
        const key = await getKey(id);
        if (key?.source === "env") throw new ProviderKeyError(`The ${id} key comes from $${key.envVar}. Unset it in your shell.`);
        removed = await removeKey(id);
    }
    forgetClient(id);
    return { auth, removed };
}
