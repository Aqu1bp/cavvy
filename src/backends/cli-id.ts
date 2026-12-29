/**
 * The CLI a provider id runs: a named instance's (claude-code@openrouter → claude-code: the same CLI, set up
 * otherwise, src/providers/instances.ts), or the id as it is. Undefined stays undefined.
 */
export function baseCli<T extends string | undefined>(provider: T): T {
    if (!provider) return provider;
    const at = provider.indexOf(INSTANCE_SEPARATOR);
    return (at > 0 ? provider.slice(0, at) : provider) as T;
}

/** Between a CLI's id and an instance's own name in the instance's provider id. */
export const INSTANCE_SEPARATOR = "@";
