import type { Counts, PluginInfo, PluginScope } from "./info";

const scopes: readonly PluginScope[] = ["user", "project", "local"];
const userOnly: readonly PluginScope[] = ["user"];

export function isPluginScope(value: unknown): value is PluginScope {
    return scopes.some((scope) => scope === value);
}

export function installScopes(trusted: boolean): readonly PluginScope[] {
    return trusted ? scopes : userOnly;
}

/** In settings order. An explicit "off" counts for both toggling and removal. */
export function setScopes(states: PluginInfo["scopes"]): PluginScope[] {
    return scopes.filter((scope) => states[scope] !== undefined);
}

/** The last layer that names this plugin wins. */
export function toggleScope(states: PluginInfo["scopes"]): PluginScope {
    return setScopes(states).at(-1) ?? "user";
}

/** Entries enabled in settings but missing locally belong beside installed plugins. */
export const isInstalled = (p: PluginInfo) => Boolean(p.installed || p.missing);

export function countsText(c: Counts): string {
    const parts: string[] = [];
    const add = (n: number, one: string) => n && parts.push(`${n} ${one}${n === 1 ? "" : "s"}`);
    add(c.commands, "command");
    add(c.agents, "agent");
    add(c.skills, "skill");
    add(c.hooks, "hook");
    add(c.mcpServers, "MCP server");
    add(c.lspServers, "language server");
    return parts.join(", ");
}
