import { expect, test } from "bun:test";
import type { PluginInfo } from "../src/server/protocol";
import { isPluginScope, setScopes, toggleScope } from "../src/plugins/choices";
import { canInstallHere, countsText, installChoices, isInstalled, pluginIndex, uninstallText, whereText } from "../gui/src/lib/plugins";

function plugin(name: string, category?: string): PluginInfo {
    return { id: name + "@demo", name, category, marketplace: "demo", enabled: false, scopes: {}, errors: [] };
}

test("Discover searches displayed categories and metadata, with stable categories and catalog order", () => {
    const a = { ...plugin("Colors", "Developer tools"), description: "Tints" };
    const b = { ...plugin("Routes", "test"), author: "Avery" };
    const c = plugin("Stamps", "tools");
    const d = plugin("Else");
    const find = pluginIndex([a, b, c, d]);
    expect(find(" DEMO ").matches).toEqual([a, b, c, d]);
    expect(find("development").matches).toEqual([a, c]);
    expect(find(" TESTING").matches).toEqual([b]);
    expect(find("tint").matches).toEqual([a]);
    expect(find("avery").matches).toEqual([b]);
    expect(find("other").matches).toEqual([d]);
    expect(find("routes").groups).toEqual([
        { name: "Development", items: [] },
        { name: "Other", items: [] },
        { name: "Testing", items: [b] },
    ]);
    expect(find("  ").matches).toEqual([a, b, c, d]);
});

test("typing never re-reads a listing's descriptions or categories", () => {
    let descriptions = 0, categories = 0;
    const find = pluginIndex(Array.from({ length: 200 }, (_, i) => ({
        ...plugin("Item " + i),
        get description() { descriptions++; return "A search match"; },
        get category() { categories++; return "Testing"; },
    })));
    for (const q of ["", "a", "se", "Testing", "item", ""]) expect(find(q).matches).toHaveLength(200);
    expect([descriptions, categories]).toEqual([200, 200]);
});

test("missing plugins stay with installed plugins and only trusted folders offer project scopes", () => {
    const counts = { commands: 1, agents: 0, skills: 3, hooks: 0, mcpServers: 0, lspServers: 1 };
    const p = plugin("Example");
    expect(isInstalled(p)).toBe(false);
    expect(isInstalled({ ...p, missing: true })).toBe(true);
    expect(isInstalled({ ...p, installed: { version: "1", installedAt: "", lastUpdated: "", counts } })).toBe(true);
    expect(countsText(counts)).toBe("1 command, 3 skills, 1 language server");
    expect(whereText(p)).toBe("Off here");
    const both = { ...p, enabled: true, scopes: { user: false, project: true } };
    expect(whereText(both)).toBe("On for everyone in this project");
    expect(uninstallText(both)).toContain("this project and from your own settings");
    const info = { trusted: true, marketplaces: [], plugins: [p] };
    expect(canInstallHere(info)).toBe(false);
    expect(canInstallHere({ ...info, cwd: "/a", trusted: false })).toBe(false);
    expect(canInstallHere({ ...info, cwd: "/a" })).toBe(true);
});

test("plugin choices follow settings precedence, including a narrower explicit off", () => {
    const names = ["user", "project", "local"] as const;
    expect(installChoices(false).map((s) => s.value)).toEqual(["user"]);
    expect(installChoices(true).map((s) => s.value)).toEqual([...names]);
    expect([null, 1, ["user"], "", "user=project", ...names].filter(isPluginScope)).toEqual([...names]);
    for (const user of [undefined, false, true]) {
        for (const project of [undefined, false, true]) {
            for (const local of [undefined, false, true]) {
                const scopes = { user, project, local };
                expect(setScopes(scopes)).toEqual(names.filter((s) => typeof scopes[s] === "boolean"));
                expect(toggleScope(scopes)).toBe(local !== undefined ? "local" : project !== undefined ? "project" : "user");
                const enabled = local ?? project ?? user ?? false;
                const p = { ...plugin("Example"), enabled, scopes };
                expect(whereText(p)).toBe(!enabled ? "Off here" : local ? "On just for you here" : project ? "On for everyone in this project" : "On for you everywhere");
            }
        }
    }
    expect(countsText({ commands: 0, skills: 0, mcpServers: 0, hooks: 0, lspServers: 0, agents: 0 })).toBe("");
});
