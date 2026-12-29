// A machine's plugins: those installed, those its marketplaces have, and the marketplaces (gui/src/components/Plugins.tsx).

import { createMemo, createSignal, onCleanup } from "solid-js";
import type { PluginActionParams, PluginScope } from "@shared/protocol";
import { canInstallHere, categoryOf, countsText, isInstalled, pluginIndex, SCOPE_DONE, installChoices, SUGGESTED, uninstallText, whereText } from "../../../../gui/src/lib/plugins";
import { basename, plural } from "../../../../gui/src/lib/format";
import { pluginCatalog, pluginFolder } from "../../../../gui/src/state/plugin-catalog";
import { act } from "../act";
import { page, type Page, type PageRow } from "../page";
import { openExternal } from "../platform";
import { nameOn } from "./sessions";

// A sheet and the pages pushed over it share one listing. A later visit
// to a different project must never borrow the old sheet's buttons.
type Place = { key: string; catalog?: number; id?: string };
type Catalog = ReturnType<typeof pluginCatalog>;
type Listing = { key: string; cwd?: string; id: number; data: Catalog; readers: number };
const listings = new Map<number, Listing>();
let next = 0;
act({ "plugin.site": (p) => openExternal(p.url) });

function catalogPage(name: string, draw: (p: Place, data: Catalog, route: Place, token: number) => () => Page) {
    page<Place>(name, (p) => {
        const { key } = p;
        const root = name === "plugins";
        const cwd = root ? pluginFolder(key) : undefined;
        let entry = root ? [...listings.values()].find((l) => l.key === key && l.cwd === cwd) : p.catalog === undefined ? undefined : listings.get(p.catalog);
        if (root && !entry) {
            entry = { key, cwd, id: ++next, data: pluginCatalog(), readers: 0 };
            listings.set(entry.id, entry);
        }
        if (!entry || entry.key !== key) return () => ({ title: "Plugins", sections: [], empty: "Open Plugins again." });
        const here = entry;
        here.readers++;
        onCleanup(() => {
            if (--here.readers) return;
            here.data.close();
            listings.delete(here.id);
        });
        if (root) void here.data.load(key, cwd).catch(() => undefined); // Shown on the page.
        const token = ++next;
        act({ [`plugin.do:${token}`]: (p) => here.data.change(p.what, p.params as PluginActionParams) });
        return draw(p, here.data, { key, catalog: here.id }, token);
    });
}

catalogPage("plugins", ({ key }, { info, loading, error, busy }, route, token) => {
    return () => {
        const v = info();
        const mine = (v?.plugins ?? []).filter(isInstalled);
        return {
            title: "Plugins", sub: nameOn(key), loading: loading(), error: error(),
            sections: !v ? [] : [
                {
                    title: mine.length ? "Installed" : undefined,
                    rows: mine.map((p): PageRow => ({
                        k: p.installed ? "toggle" : "row", id: p.id, label: p.name, detail: !p.installed ? "Not installed on this machine" : (p.errors[0] ?? `${countsText(p.installed.counts) || "Nothing loads from it"} · ${whereText(p)}`), tone: p.errors.length ? "danger" : undefined, on: p.installed && p.enabled, busy: Boolean(busy()?.endsWith(`:${p.id}`)), off: busy() !== undefined, moreOff: busy() !== undefined,
                        do: p.installed ? [`plugin.do:${token}`, { what: `toggle:${p.id}`, params: { action: p.enabled ? "disable" : "enable", id: p.id } }] : undefined, go: p.installed ? undefined : ["plugin", { ...route, id: p.id }],
                        more: [
                            ...(p.installed && !p.orphaned ? [{ label: "Update", do: [`plugin.do:${token}`, { what: `update:${p.id}`, params: { action: "update", id: p.id } }] as [string, Record<string, unknown>] }] : []),
                            ...(p.homepage ? [{ label: "Homepage", do: ["plugin.site", { url: p.homepage }] as [string, Record<string, unknown>] }] : []),
                            { label: "Uninstall", tone: "danger", do: [`plugin.do:${token}`, { what: `uninstall:${p.id}`, params: { action: "uninstall", id: p.id } }], sure: { title: `Uninstall ${p.name}?`, text: uninstallText(p), yes: "Uninstall" } },
                        ],
                    })),
                },
                { rows: [{ k: "row", id: "discover", icon: "square.grid.2x2", label: "Discover", value: String(v.plugins.length - mine.length), go: ["discover", route] }, { k: "row", id: "markets", icon: "building.columns", label: "Marketplaces", value: String(v.marketplaces.length), go: ["marketplaces", route] }, mine.some((p) => p.installed && !p.orphaned) && { k: "button", id: "update", label: "Check for updates", busy: busy() === "update:all", off: busy() !== undefined, do: [`plugin.do:${token}`, { what: "update:all", params: { action: "update" } }] }] },
            ],
        };
    };
});

catalogPage("discover", (_, { info }, route, token) => {
    const [query, setQuery] = createSignal("");
    const index = createMemo(() => pluginIndex((info()?.plugins ?? []).filter((p) => !isInstalled(p))));
    const find = `discover.find:${token}`;
    act({ [find]: (p) => void setQuery(p.text) });
    return () => {
        const q = query().trim();
        const groups = index()(q).groups.filter((c) => c.items.length);
        groups.sort((a, b) => b.items.length - a.items.length || a.name.localeCompare(b.name));
        return {
            title: "Discover", search: { text: query(), placeholder: "Search plugins", do: [find] }, empty: q ? `No plugins match “${q}”.` : info()?.marketplaces.length ? "Everything here is installed" : "No marketplaces yet",
            sections: groups.map(({ name, items }) => ({ title: name, rows: items.map((p): PageRow => ({ k: "row", id: p.id, label: p.name, detail: p.description, go: ["plugin", { ...route, id: p.id }] })) })),
        };
    };
});

catalogPage("plugin", ({ key, id }, { info, busy, change }, _, token) => {
    const [scope, setScope] = createSignal<PluginScope>("user");
    const pick = `plugin.scope:${token}`, install = `plugin.install:${token}`;
    let closed = false;
    onCleanup(() => { closed = true; });
    act({
        [pick]: (p) => {
            if (installChoices(canInstallHere(info())).some((s) => s.value === p.scope) && !busy()) setScope(p.scope);
        },
        async [install](p) {
            if (!id || p.scope !== scope() || !info()?.plugins.some((x) => x.id === id)) return;
            if (await change(`install:${id}`, { action: "install", id, scope: p.scope }) && !closed) return { close: 1 };
        },
    });
    return () => {
        const v = info();
        const p = v?.plugins.find((x) => x.id === id);
        if (!p) return { title: "", sections: [], empty: "Not listed any more." };
        const here = canInstallHere(v);
        const project = v!.cwd && basename(v!.cwd);
        return {
            title: p.name, sub: [p.author, p.version].filter(Boolean).join(" · ") || p.marketplace,
            sections: [
                { rows: [Boolean(p.description) && { k: "note", id: "about", label: p.description }, { k: "row", id: "category", label: "Category", value: categoryOf(p.category).name }, { k: "row", id: "market", label: "Marketplace", value: p.marketplace }, Boolean(p.homepage) && { k: "row", id: "site", label: "Homepage", do: ["plugin.site", { url: p.homepage }] }] },
                { title: "Install for", foot: `It can run commands on ${nameOn(key) ?? "that machine"}.`, rows: installChoices(here).map((s) => ({ k: "row", id: s.value, label: s.label, detail: s.title(project), on: scope() === s.value, off: !!busy(), do: [pick, { scope: s.value }] })) },
            ],
            buttons: [{ k: "button", id: "install", label: `Install ${SCOPE_DONE[scope()]}`, busy: busy() === `install:${id}`, off: !!busy() || (!here && scope() !== "user"), do: [install, { scope: scope() }] }],
        };
    };
});

catalogPage("marketplaces", (_, { info, busy, change }, _route, token) => {
    const [source, setSource] = createSignal("");
    const edit = `market.source:${token}`, add = `market.add:${token}`;
    act({
        [edit]: (p) => void setSource(p.text),
        async [add](p) {
            const before = source();
            if (await change("market:add", { action: "marketplaceAdd", source: (p.source ?? before).trim() }) && source() === before) setSource("");
        },
    });
    return () => {
        const l = info()?.marketplaces ?? [];
        const leaves = (name: string) => { const from = (info()?.plugins ?? []).filter((p) => p.installed && p.marketplace === name); return from.length ? `This also uninstalls ${from.map((p) => p.name).join(", ")}.` : "Its plugins won't be offered any more."; };
        return {
            title: "Marketplaces",
            sections: [
                { rows: [{ k: "field", id: "source", value: source(), placeholder: "owner/repo, git URL or folder", mono: true, draft: true, do: [edit] }, { k: "button", id: "add", label: "Add marketplace", busy: busy() === "market:add", off: !source().trim() || busy() !== undefined, do: [add] }, !l.length && { k: "button", id: "suggested", label: `Add ${SUGGESTED}`, off: busy() !== undefined, do: [add, { source: SUGGESTED }] }] },
                {
                    rows: l.map((m): PageRow => ({
                        k: "row", id: m.name, label: m.name, detail: m.error ?? m.source, tone: m.error ? "danger" : undefined, value: plural(m.plugins, "plugin"), busy: Boolean(busy()?.endsWith(`:${m.name}`)),
                        more: [{ label: "Refresh", do: [`plugin.do:${token}`, { what: `refresh:${m.name}`, params: { action: "marketplaceUpdate", name: m.name } }] }, { label: "Remove", tone: "danger", do: [`plugin.do:${token}`, { what: `remove:${m.name}`, params: { action: "marketplaceRemove", name: m.name } }], sure: { title: `Remove ${m.name}?`, text: leaves(m.name), yes: "Remove" } }],
                    })),
                },
            ],
        };
    };
});
