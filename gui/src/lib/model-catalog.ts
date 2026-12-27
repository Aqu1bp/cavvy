import type { GuiSettings, ModelSummary, ProviderModels } from "@shared/protocol";

export function fuzzy(q: string, s: string): boolean {
    q = q.toLowerCase();
    s = s.toLowerCase();
    if (s.includes(q)) return true;
    let i = 0;
    for (const ch of s) if (ch === q[i]) i++;
    return i === q.length;
}

/** What a parenthesis holds when it's an id ("claude-opus-5-5", "openai/gpt-6"), not words ("recommended"). */
const ID_LIKE = /^[\w.:/@-]*[\d/-][\w.:/@-]*$/;

/**
 * A model's name as the picker shows it, without ids. Claude Code names an alias with what it resolves
 * to, "Opus 5.5 (claude-opus-5-5)": that's "Opus 5.5". A model with no name goes by its id. Search
 * still matches the full name and the id.
 */
export function modelName(m: { name?: string; id: string }): string {
    const full = m.name || m.id;
    const paren = full.match(/^(.*\S)\s+\(([^()\s]+)\)$/);
    return paren && ID_LIKE.test(paren[2]!) ? paren[1]! : full;
}

/** What a saved model that can't be found is called: its provider was removed or turned off. Never its id. */
export const UNAVAILABLE_MODEL = "Unavailable model";

/**
 * A saved model's ref ("provider:model") as the user knows it, from the listed models: its name and its provider's, the
 * model id alone for one its provider doesn't list (typed by hand), or `unavailable` when its provider isn't there.
 */
export function refLabel(ref: string, models: readonly ProviderModels[]): { name: string; provider?: string; unavailable?: true } {
    const at = ref.indexOf(":");
    const provider = at > 0 ? ref.slice(0, at) : "";
    const g = models.find((x) => x.provider === provider);
    const m = g?.models.find((x) => x.ref === ref);
    if (m) return { name: modelName(m), provider: g!.providerName };
    if (g) return { name: ref.slice(at + 1), provider: g.providerName };
    return { name: UNAVAILABLE_MODEL, unavailable: true };
}

/** Look up just the relevant provider. Flattening every provider on a reactive read
 * also subscribes the caller to changes to every unrelated model. */
export function listedModel(ref: string | undefined, groups: readonly ProviderModels[]): ModelSummary | undefined {
    if (!ref) return undefined;
    const provider = ref.slice(0, ref.indexOf(":"));
    return groups.find((g) => g.provider === provider)?.models.find((m) => m.ref === ref);
}

export function defaultRef(settings: Pick<GuiSettings, "model" | "autoModel">, groups: readonly ProviderModels[]) {
    const ref = settings.model;
    return ref && (!groups.length || !refLabel(ref, groups).unavailable) ? ref : (settings.autoModel ?? ref);
}

/** Always keep the current model visible, even when deprecated. */
export function pickerGroups(listed: readonly ProviderModels[], current: string | undefined) {
    return listed
        .map((g) => ({ ...g, models: g.models.filter((m) => !m.deprecated || m.ref === current) }))
        .filter((g) => g.models.length || g.status === "error");
}
