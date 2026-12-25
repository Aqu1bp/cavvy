// A machine's plugins: those installed, those its marketplaces have, and the marketplaces (gui/src/components/Plugins.tsx).

import { createSignal } from "solid-js";
import type { PluginActionParams, PluginInfo, PluginsInfo } from "@shared/protocol";
import { countsText, SCOPE_DONE, SCOPES, SUGGESTED, uninstallText, whereText } from "../../../../gui/src/components/Plugins";
import { categoryOf } from "../../../../gui/src/lib/plugins";
import { basename, plural } from "@words/format";
import { app, homeOn } from "../../../../gui/src/state/app";
import { linkFor } from "../../../../gui/src/state/machines";
import { reportError, toast } from "../../../../gui/src/state/toasts";
import { act } from "../act";
import { asked, page, type PageRow } from "../page";
import { openExternal } from "../platform";
import { nameOn } from "./sessions";

/** Each machine's, as last listed: the pages over one another show the same. */
const [lists, setLists] = createSignal<Record<string, PluginsInfo>>({});
const [busy, setBusy] = createSignal<string>();
const folderOn = (key: string) => {
    const s = app.activeId !== undefined ? app.sessions.find((x) => x.id === app.activeId) : undefined;
    return s ? (s.machine === key ? s.cwd : undefined) : homeOn() === key ? app.homeCwd : undefined;
};
async function change(key: string, what: string, params: PluginActionParams): Promise<boolean> {
    if (busy()) return false;
    setBusy(what);
    try {
        const r = await (await linkFor(key)).call("plugins.action", { ...params, cwd: lists()[key]?.cwd } as PluginActionParams);
        setLists((l) => ({ ...l, [key]: r }));
        toast(r.message.split("\n")[0]!.replace(/^✔\s*/, ""), "success");
        return true;
    } catch (e) {
        reportError(e);
        return false;
    } finally {
        setBusy(undefined);
    }
}
act({
    "plugin.do": (p) => change(p.key, p.what, p.params),
    async "plugin.install"(p) { return (await change(p.key, `install:${p.id}`, { action: "install", id: p.id, scope: p.scope })) ? { close: 1 } : undefined; },
    "plugin.site": (p) => openExternal(p.url),
});

page<{ key: string }>("plugins", ({ key }) => {
    const got = asked(async () => { const r = await (await linkFor(key)).call("plugins.list", { cwd: folderOn(key) }); setLists((l) => ({ ...l, [key]: r })); return r; });
    return () => {
        const v = lists()[key];
        const mine = (v?.plugins ?? []).filter((p) => p.installed || p.missing);
        return {
            title: "Plugins", sub: nameOn(key), loading: !got.get() && !got.error(), error: got.error(),
            sections: !v ? [] : [
                {
                    title: mine.length ? "Installed" : undefined,
                    rows: mine.map((p): PageRow => ({
                        k: p.installed ? "toggle" : "row", id: p.id, label: p.name, detail: !p.installed ? "Not installed on this machine" : (p.errors[0] ?? `${countsText(p.installed.counts) || "Nothing loads from it"} · ${whereText(p)}`), tone: p.errors.length ? "danger" : undefined, on: p.installed && p.enabled, busy: Boolean(busy()?.endsWith(`:${p.id}`)), off: busy() !== undefined, moreOff: busy() !== undefined,
                        do: p.installed ? ["plugin.do", { key, what: `toggle:${p.id}`, params: { action: p.enabled ? "disable" : "enable", id: p.id } }] : undefined, go: p.installed ? undefined : ["plugin", { key, id: p.id }],
                        more: [
                            ...(p.installed && !p.orphaned ? [{ label: "Update", do: ["plugin.do", { key, what: `update:${p.id}`, params: { action: "update", id: p.id } }] as [string, Record<string, unknown>] }] : []),
                            ...(p.homepage ? [{ label: "Homepage", do: ["plugin.site", { url: p.homepage }] as [string, Record<string, unknown>] }] : []),
                            { label: "Uninstall", tone: "danger", do: ["plugin.do", { key, what: `uninstall:${p.id}`, params: { action: "uninstall", id: p.id } }], sure: { title: `Uninstall ${p.name}?`, text: uninstallText(p), yes: "Uninstall" } },
                        ],
                    })),
                },
                { rows: [{ k: "row", id: "discover", icon: "square.grid.2x2", label: "Discover", value: String(v.plugins.length - mine.length), go: ["discover", { key }] }, { k: "row", id: "markets", icon: "building.columns", label: "Marketplaces", value: String(v.marketplaces.length), go: ["marketplaces", { key }] }, mine.some((p) => p.installed && !p.orphaned) && { k: "button", id: "update", label: "Check for updates", busy: busy() === "update:all", off: busy() !== undefined, do: ["plugin.do", { key, what: "update:all", params: { action: "update" } }] }] },
            ],
        };
    };
});

page<{ key: string }>("discover", ({ key }) => {
    const [query, setQuery] = createSignal("");
    act({ "discover.find": (p) => void setQuery(p.text) });
    return () => {
        const all = (lists()[key]?.plugins ?? []).filter((p) => !p.installed && !p.missing);
        const q = query().trim().toLowerCase();
        const by = new Map<string, PluginInfo[]>();
        for (const p of all) {
            const c = categoryOf(p.category).name;
            if (q && !`${p.name} ${p.description ?? ""} ${p.author ?? ""} ${p.marketplace} ${c}`.toLowerCase().includes(q)) continue;
            by.set(c, [...(by.get(c) ?? []), p]);
        }
        return {
            title: "Discover", search: { text: query(), placeholder: "Search plugins", do: ["discover.find"] }, empty: q ? `No plugins match “${query().trim()}”.` : lists()[key]?.marketplaces.length ? "Everything here is installed" : "No marketplaces yet",
            sections: [...by].sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0])).map(([title, l]) => ({ title, rows: l.map((p): PageRow => ({ k: "row", id: p.id, label: p.name, detail: p.description, go: ["plugin", { key, id: p.id }] })) })),
        };
    };
});

page<{ key: string; id: string }>("plugin", ({ key, id }) => {
    const [scope, setScope] = createSignal<"user" | "project" | "local">("user");
    act({ "plugin.scope": (p) => void setScope(p.scope) });
    return () => {
        const v = lists()[key];
        const p = v?.plugins.find((x) => x.id === id);
        if (!p) return { title: "", sections: [], empty: "Not listed any more." };
        const here = Boolean(v!.cwd && v!.trusted);
        const project = v!.cwd && basename(v!.cwd);
        return {
            title: p.name, sub: [p.author, p.version].filter(Boolean).join(" · ") || p.marketplace,
            sections: [
                { rows: [Boolean(p.description) && { k: "note", id: "about", label: p.description }, { k: "row", id: "category", label: "Category", value: categoryOf(p.category).name }, { k: "row", id: "market", label: "Marketplace", value: p.marketplace }, Boolean(p.homepage) && { k: "row", id: "site", label: "Homepage", do: ["plugin.site", { url: p.homepage }] }] },
                { title: "Install for", foot: `It can run commands on ${nameOn(key) ?? "that machine"}.`, rows: SCOPES.filter((s) => here || s.value === "user").map((s) => ({ k: "row", id: s.value, label: s.label, detail: s.title(project), on: scope() === s.value, do: ["plugin.scope", { scope: s.value }] })) },
            ],
            buttons: [{ k: "button", id: "install", label: `Install ${SCOPE_DONE[scope()]}`, busy: busy() === `install:${id}`, off: busy() !== undefined, do: ["plugin.install", { key, id, scope: scope() }] }],
        };
    };
});

page<{ key: string }>("marketplaces", ({ key }) => {
    const [source, setSource] = createSignal("");
    act({ "market.source": (p) => void setSource(p.text), async "market.add"(p) { if (await change(key, "market:add", { action: "marketplaceAdd", source: (p.source ?? source()).trim() })) setSource(""); } });
    return () => {
        const l = lists()[key]?.marketplaces ?? [];
        const leaves = (name: string) => { const from = (lists()[key]?.plugins ?? []).filter((p) => p.installed && p.marketplace === name); return from.length ? `This also uninstalls ${from.map((p) => p.name).join(", ")}.` : "Its plugins won't be offered any more."; };
        return {
            title: "Marketplaces",
            sections: [
                { rows: [{ k: "field", id: "source", value: source(), placeholder: "owner/repo, git URL or folder", mono: true, draft: true, do: ["market.source"] }, { k: "button", id: "add", label: "Add marketplace", busy: busy() === "market:add", off: !source().trim() || busy() !== undefined, do: ["market.add"] }, !l.length && { k: "button", id: "suggested", label: `Add ${SUGGESTED}`, off: busy() !== undefined, do: ["market.add", { source: SUGGESTED }] }] },
                {
                    rows: l.map((m): PageRow => ({
                        k: "row", id: m.name, label: m.name, detail: m.error ?? m.source, tone: m.error ? "danger" : undefined, value: plural(m.plugins, "plugin"), busy: Boolean(busy()?.endsWith(`:${m.name}`)),
                        more: [{ label: "Refresh", do: ["plugin.do", { key, what: `refresh:${m.name}`, params: { action: "marketplaceUpdate", name: m.name } }] }, { label: "Remove", tone: "danger", do: ["plugin.do", { key, what: `remove:${m.name}`, params: { action: "marketplaceRemove", name: m.name } }], sure: { title: `Remove ${m.name}?`, text: leaves(m.name), yes: "Remove" } }],
                    })),
                },
            ],
        };
    };
});
