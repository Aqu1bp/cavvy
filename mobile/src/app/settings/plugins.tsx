// A machine's plugins, as the desktop's Plugins: Installed (on or off, and
// what loads), Discover (the marketplaces' catalogs, by category, to install),
// and Marketplaces (add or remove a catalog). A plugin opens its sheet. On the
// phone there's no project in view: what's on or off is the user's own setting.

import { useEffect, useMemo, useRef, useState } from "react";
import { Alert, ScrollView, Switch, View } from "react-native";
import { Loading } from "../../ui/Loading";
import { TextInput } from "../../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import * as Haptics from "expo-haptics";
import type { PluginInfo, PluginMarketplaceInfo, PluginsInfo } from "@shared/protocol";
import { ago, tildify } from "../../../../gui/src/lib/format";
import { categoryOf } from "../../../../gui/src/lib/plugins";
import type { Machine } from "../../state/machine";
import { useStore } from "../../state/store";
import { agoText, useAsk, useAway, useHello, useMachine } from "../../settings/data";
import { Field, Group, Note, Page, Quiet, Row, Tabs, Verb } from "../../settings/kit";
import { countsText, PluginMark, pluginAct, pluginBusy, PLUGINS, SUGGESTED, whereText } from "../../settings/plugins";
import { markShown } from "../../ui/perf";
import { T } from "../../ui/Text";
import { Tap } from "../../ui/Tap";
import { hairline, radius, usePalette } from "../../ui/theme";
import { RefreshCw, Search, Store, X } from "../../ui/icons";

type Shown = "installed" | "discover" | "marketplaces";

export default function Plugins() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const m = useMachine(id);
    const away = useAway(m);
    const { data, error, loading, reload } = useAsk<PluginsInfo>(m, PLUGINS, (x) => x.call("plugins.list", {}));
    const [view, setView] = useState<Shown>();
    useEffect(() => markShown("plugins"), []);
    if (!m)
        return (
            <Page title="Plugins">
                <Note>Not connected</Note>
            </Page>
        );
    const installed = (data?.plugins ?? []).filter((x) => x.installed || x.missing);
    const available = (data?.plugins ?? []).filter((x) => !x.installed && !x.missing);
    const markets = data?.marketplaces ?? [];
    // First look with nothing installed: what there is to install.
    const shown: Shown = view ?? (data && !installed.length ? (markets.length ? "discover" : "marketplaces") : "installed");
    return (
        <Page title="Plugins" sub={m.name} keyboard>
            {away ? <Note>{away}</Note> : null}
            {loading ? <Quiet /> : null}
            {error && !data ? (
                <Group note={error}>
                    <Row label="Try again" tone="accentText" onPress={reload} />
                </Group>
            ) : null}
            {data ? (
                <View pointerEvents={away ? "none" : "auto"} style={{ opacity: away ? 0.5 : 1 }}>
                    <Tabs
                        value={shown}
                        onChange={setView}
                        options={[
                            { value: "installed", label: `Installed ${installed.length}` },
                            { value: "discover", label: `Discover ${available.length}` },
                            { value: "marketplaces", label: `Marketplaces ${markets.length}` },
                        ]}
                    />
                    {shown === "installed" ? (
                        <Installed m={m} list={installed} available={available.length} go={setView} />
                    ) : shown === "discover" ? (
                        <Discover m={m} list={available} markets={markets} go={setView} />
                    ) : (
                        <Markets m={m} markets={markets} installed={installed} />
                    )}
                </View>
            ) : null}
        </Page>
    );
}

const open = (m: Machine, pl: PluginInfo) => router.push({ pathname: "/settings/plugin", params: { id: m.id, plugin: pl.id } });

function Installed({ m, list, available, go }: { m: Machine; list: PluginInfo[]; available: number; go: (v: Shown) => void }) {
    const p = usePalette();
    const busy = useStore(pluginBusy);
    if (!list.length)
        return (
            <Group note="No plugins installed">
                {available ? <Row label="Browse plugins" tone="accentText" onPress={() => go("discover")} /> : <Row label="Add a marketplace" tone="accentText" onPress={() => go("marketplaces")} />}
            </Group>
        );
    return (
        <>
            <Group>
                {list.map((pl) => (
                    <Row
                        key={pl.id}
                        icon={<PluginMark plugin={pl} size={30} />}
                        label={pl.name}
                        detail={
                            pl.installed
                                ? [
                                      `${countsText(pl.installed.counts) || "Nothing loads from it"}. ${whereText(pl)}.`,
                                      pl.errors.length ? `${pl.errors.length} ${pl.errors.length === 1 ? "problem" : "problems"}` : undefined,
                                  ]
                                      .filter(Boolean)
                                      .join(" ")
                                : "Turned on in settings, but not installed."
                        }
                        detailTone={pl.errors.length || pl.missing ? "warn" : "fg3"}
                        onPress={() => open(m, pl)}
                        right={
                            pl.installed ? (
                                <Switch
                                    style={{ alignSelf: "center" }}
                                    accessibilityLabel={`${pl.name} on`}
                                    value={pl.enabled}
                                    disabled={!!busy}
                                    trackColor={{ true: p.accent }}
                                    onValueChange={(on) => {
                                        void Haptics.selectionAsync().catch(() => undefined);
                                        void pluginAct(m, `toggle:${pl.id}`, { action: on ? "enable" : "disable", id: pl.id });
                                    }}
                                />
                            ) : (
                                <Verb label="Install" />
                            )
                        }
                    />
                ))}
            </Group>
            {list.some((x) => x.installed && !x.orphaned) ? (
                <Group>
                    <Row
                        label="Check for updates"
                        busy={busy === "update:all"}
                        disabled={!!busy && busy !== "update:all"}
                        onPress={() => void pluginAct(m, "update:all", { action: "update" })}
                        chevron={false}
                    />
                </Group>
            ) : null}
        </>
    );
}

function Discover({ m, list, markets, go }: { m: Machine; list: PluginInfo[]; markets: PluginMarketplaceInfo[]; go: (v: Shown) => void }) {
    const p = usePalette();
    const busy = useStore(pluginBusy);
    const [query, setQuery] = useState("");
    const [category, setCategory] = useState<string>();
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    const match = (x: PluginInfo) => {
        const q = query.trim().toLowerCase();
        return !q || `${x.name} ${x.description ?? ""} ${x.author ?? ""} ${x.marketplace} ${categoryOf(x.category).name}`.toLowerCase().includes(q);
    };
    // A stable order (most plugins first), each with what the search leaves in it.
    const categories = useMemo(() => {
        const counts = new Map<string, number>();
        for (const x of list) counts.set(categoryOf(x.category).name, (counts.get(categoryOf(x.category).name) ?? 0) + 1);
        return [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).map(([name]) => name);
    }, [list]);
    if (!markets.length)
        return (
            <Group note="A marketplace is a catalog of plugins.">
                <Row
                    label="Add Anthropic's marketplace"
                    tone="accentText"
                    busy={busy === "market:add"}
                    onPress={() => void pluginAct(m, "market:add", { action: "marketplaceAdd", source: SUGGESTED })}
                    chevron={false}
                />
                <Row label="Add another" onPress={() => go("marketplaces")} />
            </Group>
        );
    if (!list.length) return <Note>Everything is installed</Note>;
    const shown = list.filter((x) => (!category || categoryOf(x.category).name === category) && match(x));
    return (
        <>
            <View
                style={{
                    marginHorizontal: 16,
                    marginBottom: 12,
                    height: 44,
                    borderRadius: 12,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 8,
                    paddingLeft: 12,
                    paddingRight: 6,
                    backgroundColor: p.fill1,
                }}
            >
                <Search size={17} color={p.fg3} strokeWidth={2} />
                <TextInput
                    ref={input}
                    onChangeText={setQuery}
                    placeholder={`Search ${list.length} ${list.length === 1 ? "plugin" : "plugins"}`}
                    placeholderTextColor={p.fg3}
                    autoCorrect={false}
                    autoCapitalize="none"
                    returnKeyType="search"
                    accessibilityLabel="Search plugins"
                    style={{ flex: 1, color: p.fg, fontSize: 16, height: 44 }}
                />
                {query ? (
                    <Tap
                        accessibilityRole="button"
                        accessibilityLabel="Clear search"
                        onPress={() => {
                            input.current?.clear();
                            setQuery("");
                        }}
                        style={{ width: 32, height: 32, alignItems: "center", justifyContent: "center" }}
                    >
                        <X size={16} color={p.fg3} strokeWidth={2.2} />
                    </Tap>
                ) : null}
            </View>
            {categories.length > 1 ? (
                <View collapsable={false} style={{ height: 36, marginBottom: 14 }}>
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 16, gap: 8, alignItems: "center" }}>
                        {[undefined, ...categories].map((c) => {
                            const on = c === category;
                            const n = list.filter((x) => (!c || categoryOf(x.category).name === c) && match(x)).length;
                            if (c && !n && !on) return null;
                            const hue = c ? categoryOf(list.find((x) => categoryOf(x.category).name === c)?.category).hue : undefined;
                            return (
                                <Tap
                                    key={c ?? "all"}
                                    accessibilityRole="button"
                                    accessibilityState={{ selected: on }}
                                    accessibilityLabel={`${c ?? "All"}, ${n}`}
                                    onPress={() => setCategory(on ? undefined : c)}
                                    style={{ height: 36, paddingHorizontal: 13, borderRadius: radius.chip, flexDirection: "row", alignItems: "center", gap: 7, backgroundColor: on ? p.accentSoft : "transparent", borderWidth: hairline, borderColor: on ? "transparent" : p.lineStrong }}
                                >
                                    {hue ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: hue }} /> : null}
                                    <T v="small" weight={on ? "600" : "500"} tone={on ? "accentText" : "fg2"}>
                                        {c ?? "All"}
                                    </T>
                                    <T v="meta" tone="fg4">
                                        {n}
                                    </T>
                                </Tap>
                            );
                        })}
                    </ScrollView>
                </View>
            ) : null}
            {shown.length ? (
                <Group note={`Plugins can run commands on ${m.name}, so install only from people you trust.`}>
                    {shown.map((pl) => (
                        <Row
                            key={pl.id}
                            icon={<PluginMark plugin={pl} size={30} />}
                            label={pl.name}
                            detail={[pl.author ?? pl.marketplace, pl.description].filter(Boolean).join(" · ")}
                            onPress={() => open(m, pl)}
                            right={
                                busy === `install:${pl.id}` ? (
                                    <Loading size="small" color={p.fg3} />
                                ) : (
                                    <Tap
                                        accessibilityRole="button"
                                        accessibilityLabel={`Install ${pl.name}`}
                                        disabled={!!busy}
                                        onPress={() => void pluginAct(m, `install:${pl.id}`, { action: "install", id: pl.id, scope: "user" })}
                                        style={{ paddingVertical: 8, paddingLeft: 8 }}
                                    >
                                        <Verb label="Install" />
                                    </Tap>
                                )
                            }
                        />
                    ))}
                </Group>
            ) : (
                <Note>{query.trim() ? `No plugins match “${query.trim()}”` : `Nothing in ${category}`}</Note>
            )}
        </>
    );
}

function Markets({ m, markets, installed }: { m: Machine; markets: PluginMarketplaceInfo[]; installed: PluginInfo[] }) {
    const p = usePalette();
    const hello = useHello(m);
    const busy = useStore(pluginBusy);
    const source = useRef("");
    const field = useRef<React.ComponentRef<typeof TextInput>>(null);
    const [typed, setTyped] = useState(false);
    const add = (src = source.current.trim()) => {
        if (!src) return field.current?.focus();
        void pluginAct(m, "market:add", { action: "marketplaceAdd", source: src }).then((ok) => {
            if (!ok || src !== source.current.trim()) return;
            field.current?.clear();
            source.current = "";
            setTyped(false);
        });
    };
    const remove = (mk: PluginMarketplaceInfo) => {
        const from = installed.filter((pl) => pl.marketplace === mk.name && pl.installed);
        Alert.alert(`Remove ${mk.name}?`, from.length ? `This also uninstalls ${from.map((pl) => pl.name).join(", ")}.` : "Its plugins won't be offered any more.", [
            { text: "Cancel", style: "cancel" },
            { text: "Remove", style: "destructive", onPress: () => void pluginAct(m, `market:remove:${mk.name}`, { action: "marketplaceRemove", name: mk.name }) },
        ]);
    };
    return (
        <>
            <View style={{ paddingHorizontal: 16, gap: 10, marginBottom: 22 }}>
                <Field
                    ref={field}
                    placeholder="owner/repo, git URL, folder or marketplace.json"
                    accessibilityLabel="Marketplace source"
                    returnKeyType="done"
                    onChangeText={(t) => {
                        source.current = t;
                        setTyped(!!t.trim());
                    }}
                    onSubmitEditing={() => add()}
                />
                {typed ? <Row label="Add marketplace" tone="accentText" busy={busy === "market:add"} disabled={!!busy} onPress={() => add()} chevron={false} /> : null}
            </View>
            {markets.length ? (
                <Group title="Added">
                    {markets.map((mk) => {
                        const local = mk.kind === "directory" || mk.kind === "file";
                        const updated = mk.lastUpdated ? Date.parse(mk.lastUpdated) : NaN;
                        const key = `market:update:${mk.name}`;
                        return (
                            <Row
                                key={mk.name}
                                icon={<Store size={20} color={p.fg2} strokeWidth={2} />}
                                label={mk.name}
                                detail={[
                                    `${mk.plugins} ${mk.plugins === 1 ? "plugin" : "plugins"}`,
                                    local ? tildify(mk.source, hello?.homeDir) : mk.source,
                                    Number.isNaN(updated) ? undefined : `updated ${agoText(ago(updated))}`,
                                    mk.error,
                                    ...mk.warnings.slice(0, 2),
                                ]
                                    .filter(Boolean)
                                    .join(" · ")}
                                detailTone={mk.error ? "danger" : "fg3"}
                                right={
                                    <View style={{ flexDirection: "row", alignItems: "center" }}>
                                        <Tap
                                            accessibilityRole="button"
                                            accessibilityLabel={`Update ${mk.name}`}
                                            disabled={!!busy}
                                            onPress={() => void pluginAct(m, key, { action: "marketplaceUpdate", name: mk.name })}
                                            style={{ width: 40, height: 44, alignItems: "center", justifyContent: "center" }}
                                        >
                                            {busy === key ? <Loading size="small" color={p.fg3} /> : <RefreshCw size={18} color={p.fg2} />}
                                        </Tap>
                                        <Tap
                                            accessibilityRole="button"
                                            accessibilityLabel={`Remove ${mk.name}`}
                                            disabled={!!busy}
                                            onPress={() => remove(mk)}
                                            style={{ width: 40, height: 44, alignItems: "center", justifyContent: "center" }}
                                        >
                                            <X size={18} color={p.fg2} />
                                        </Tap>
                                    </View>
                                }
                            />
                        );
                    })}
                </Group>
            ) : (
                <Group note="No marketplaces yet">
                    <Row label={`Add ${SUGGESTED}`} tone="accentText" busy={busy === "market:add"} onPress={() => add(SUGGESTED)} chevron={false} />
                </Group>
            )}
        </>
    );
}
