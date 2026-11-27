// What Settings → Plugins on the phone shares between its screen and a
// plugin's sheet: the change under way, how a change goes to the machine (its
// answer is the new list), and a plugin's mark and words, as the desktop's
// (gui/src/components/Plugins.tsx, gui/src/lib/plugins.ts).

import { View } from "react-native";
import type { PluginActionParams, PluginInfo, PluginsInfo } from "@shared/protocol";
import { categoryOf, type CategoryIcon } from "../../../gui/src/lib/plugins";
import { say } from "../state/app";
import type { Machine } from "../state/machine";
import { Store } from "../state/store";
import { errorText, keep } from "./data";
import { Activity, Briefcase, CodeXml, Database, FlaskConical, GraduationCap, Palette, Puzzle, Rocket, Shield } from "../ui/icons";

export const PLUGINS = "plugins";

/** Offered when no marketplace is added yet. */
export const SUGGESTED = "anthropics/claude-plugins-official";

/** The change under way, by what it's about ("install:fmt@m"): only that row shows it, and no other starts meanwhile. */
export const pluginBusy = new Store<string | undefined>(undefined);

/** A change to plugins or marketplaces on the machine: the list it answers with replaces what's shown. */
export async function pluginAct(m: Machine, key: string, params: PluginActionParams): Promise<boolean> {
    if (pluginBusy.get()) return false;
    pluginBusy.set(key);
    try {
        const r = await m.call("plugins.action", params, 120_000);
        const { message, ...info } = r;
        keep(`${m.id}|${PLUGINS}`, info as PluginsInfo);
        say(message.split("\n")[0]!.replace(/^✔\s*/, ""));
        return true;
    } catch (e) {
        say(errorText(e), "error");
        return false;
    } finally {
        pluginBusy.set(undefined);
    }
}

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
    if (!pl.enabled) return "Off";
    const on = (["local", "project", "user"] as const).find((s) => pl.scopes[s]);
    return on === "local" ? "On just for you here" : on === "project" ? "On for everyone in this project" : "On for you everywhere";
}

/** What uninstalling takes it out of. */
export function uninstallText(pl: PluginInfo): string {
    const here = pl.scopes.project !== undefined || pl.scopes.local !== undefined;
    return here && pl.scopes.user !== undefined ? "It's removed from this project and from your own settings." : here ? "It's removed from this project." : "It's removed from your own settings.";
}

const ICONS: Record<CategoryIcon, typeof Puzzle> = {
    code: CodeXml,
    briefcase: Briefcase,
    palette: Palette,
    shield: Shield,
    flask: FlaskConical,
    database: Database,
    graduation: GraduationCap,
    activity: Activity,
    rocket: Rocket,
    puzzle: Puzzle,
};

/** A plugin's mark: its category's icon on the category's tint. */
export function PluginMark({ plugin, size = 32 }: { plugin: Pick<PluginInfo, "category">; size?: number }) {
    const cat = categoryOf(plugin.category);
    const Icon = ICONS[cat.icon];
    return (
        <View style={{ width: size, height: size, borderRadius: size * 0.28, backgroundColor: `${cat.hue}24`, alignItems: "center", justifyContent: "center" }}>
            <Icon size={Math.round(size * 0.5)} color={cat.hue} strokeWidth={1.9} />
        </View>
    );
}
