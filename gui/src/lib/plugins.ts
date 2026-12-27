// What Settings → Plugins shows about a plugin beyond the listing: its category's
// name, hue and icon, and the GitHub account whose logo marks it.

import type { PluginInfo, PluginMarketplaceInfo, PluginScope, PluginsInfo } from "@shared/protocol";

export type CategoryIcon = "code" | "briefcase" | "palette" | "shield" | "flask" | "database" | "graduation" | "activity" | "rocket" | "puzzle";

interface Category {
    name: string;
    /** The mark's tint and the category's dot: one hue per category, the same in both schemes. */
    hue: string;
    icon: CategoryIcon;
}

const KNOWN: Record<string, Category> = {
    development: { name: "Development", hue: "#2a78d6", icon: "code" },
    productivity: { name: "Productivity", hue: "#e8a200", icon: "briefcase" },
    design: { name: "Design", hue: "#d6517f", icon: "palette" },
    security: { name: "Security", hue: "#e34948", icon: "shield" },
    testing: { name: "Testing", hue: "#1baf7a", icon: "flask" },
    data: { name: "Data", hue: "#6250d6", icon: "database" },
    learning: { name: "Learning", hue: "#0f9b8e", icon: "graduation" },
    monitoring: { name: "Monitoring", hue: "#eb6834", icon: "activity" },
    deployment: { name: "Deployment", hue: "#5b5e66", icon: "rocket" },
};
const ALIASES: Record<string, string> = { database: "data", databases: "data", devops: "deployment", education: "learning", observability: "monitoring", test: "testing", tools: "development", "developer-tools": "development" };
const OTHER = { hue: "#5b5e66", icon: "puzzle" as const };

/** A plugin's category as the page shows it; one it doesn't know keeps its own name, in neutral ink. */
export function categoryOf(raw?: string): Category {
    const key = raw?.trim().toLowerCase().replace(/\s+/g, "-") ?? "";
    const known = KNOWN[ALIASES[key] ?? key];
    if (known) return known;
    if (!key) return { name: "Other", ...OTHER };
    return { name: raw!.trim().replace(/^./, (c) => c.toUpperCase()), ...OTHER };
}

/** A GitHub user or organization name. */
const OWNER = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;

/**
 * The GitHub account whose avatar marks a plugin: where its source ("github:owner/repo") or homepage says
 * it lives. Not the marketplace's own account: one logo on half the catalog says nothing, so those plugins
 * keep their category's icon.
 */
export function logoOwner(p: Pick<PluginInfo, "source" | "homepage" | "marketplace">, markets: PluginMarketplaceInfo[]): string | undefined {
    const owner = p.source?.match(/^github:([^/#\s]+)\//)?.[1] ?? p.homepage?.match(/^https?:\/\/(?:www\.)?github\.com\/([^/?#\s]+)/i)?.[1];
    if (!owner || !OWNER.test(owner)) return undefined;
    const market = markets.find((m) => m.name === p.marketplace);
    const marketOwner = market?.kind === "github" ? market.source.split("/")[0] : undefined;
    return marketOwner?.toLowerCase() === owner.toLowerCase() ? undefined : owner;
}

/** Offered when no marketplace is added yet. */
export const SUGGESTED = "anthropics/claude-plugins-official";

export const SCOPES: { value: PluginScope; label: string; title: (project?: string) => string }[] = [
    { value: "user", label: "For me", title: () => "On in every project, just for you" },
    { value: "project", label: "This project", title: (p) => `Shared with everyone in ${p ?? "the project"}` },
    { value: "local", label: "Just me, here", title: (p) => `Only you, only in ${p ?? "this project"}` },
];
export const SCOPE_DONE: Record<PluginScope, string> = { user: "for me", project: "for this project", local: "just for me, here" };

export function countsText(c: NonNullable<PluginInfo["installed"]>["counts"]): string {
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

/** Where an installed plugin is on: "On for you everywhere", "Off here". */
export function whereText(pl: PluginInfo): string {
    if (!pl.enabled) return "Off here";
    const on = (["local", "project", "user"] as const).find((s) => pl.scopes[s]);
    return on === "local" ? "On just for you here" : on === "project" ? "On for everyone in this project" : "On for you everywhere";
}

/** What uninstalling takes it out of: the settings it's set in (as the server removes it: every scope that names it, on or off). */
export function uninstallText(pl: PluginInfo): string {
    const here = pl.scopes.project !== undefined || pl.scopes.local !== undefined;
    return here && pl.scopes.user !== undefined ? "It's removed from this project and from your own settings." : here ? "It's removed from this project." : "It's removed from your own settings.";
}

/** Entries enabled in settings but missing locally belong beside installed plugins. */
export const isInstalled = (p: PluginInfo) => Boolean(p.installed || p.missing);
export const canInstallHere = (info?: PluginsInfo) => Boolean(info?.cwd && info.trusted);

export function pluginSearchText(p: PluginInfo, category = categoryOf(p.category).name) {
    return `${p.name} ${p.description ?? ""} ${p.author ?? ""} ${p.marketplace} ${category}`.toLowerCase();
}

/** Index the current Discover listing once. Keep catalog order within each group
 * and across all results. The Mac's category chips stay in total-size order
 * while the phone orders its sections by the number left after filtering. */
export function pluginIndex(available: PluginInfo[]) {
    const byName = new Map<string, { name: string; total: number; index: number }>();
    const entries = available.map((plugin) => {
        const { name } = categoryOf(plugin.category);
        let group = byName.get(name);
        if (!group) byName.set(name, (group = { name, total: 0, index: 0 }));
        group.total++;
        return { plugin, group, text: pluginSearchText(plugin, name) };
    });
    const order = [...byName.values()].sort((a, b) => b.total - a.total || a.name.localeCompare(b.name));
    order.forEach((group, i) => { group.index = i; });
    return (query: string) => {
        const q = query.trim().toLowerCase();
        const matches: PluginInfo[] = [];
        const groups = order.map(({ name }) => ({ name, items: [] as PluginInfo[] }));
        for (const { plugin, group, text } of entries) {
            if (q && !text.includes(q)) continue;
            matches.push(plugin);
            groups[group.index]!.items.push(plugin);
        }
        return { matches, groups };
    };
}
