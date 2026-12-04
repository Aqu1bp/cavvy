// A plugin, from the machine's Plugins: what it is and who makes it, then
// Install (for you, everywhere: the phone has no project in view), or, once
// installed, Update, its homepage, and Uninstall.

import { useEffect } from "react";
import { Alert, Linking, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import type { PluginsInfo } from "@shared/protocol";
import { categoryOf } from "../../../../gui/src/lib/plugins";
import { useStore } from "../../state/store";
import { useKept, useMachine, useOpen } from "../../settings/data";
import { countsText, PluginMark, pluginAct, pluginBusy, PLUGINS, uninstallText, whereText } from "../../settings/plugins";
import { Button } from "../../ui/Button";
import { Choice } from "../../ui/Choice";
import { markShown } from "../../ui/perf";
import { SheetScroll } from "../../ui/Sheet";
import { T } from "../../ui/Text";
import { usePalette } from "../../ui/theme";
import { Globe, RefreshCw, Trash2 } from "../../ui/icons";

export default function PluginSheet() {
    const { id, plugin } = useLocalSearchParams<{ id: string; plugin: string }>();
    const p = usePalette();
    const m = useMachine(id);
    const open = useOpen(m);
    const info = useKept<PluginsInfo>(m, PLUGINS);
    const busy = useStore(pluginBusy);
    const pl = info?.plugins.find((x) => x.id === plugin);
    useEffect(() => markShown("plugin sheet"), []);
    if (!m || !pl)
        return (
            <SheetScroll title="Plugin">
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20 }}>
                    Not connected
                </T>
            </SheetScroll>
        );
    const cat = categoryOf(pl.category);
    const uninstall = () =>
        Alert.alert(`Uninstall ${pl.name}?`, uninstallText(pl), [
            { text: "Cancel", style: "cancel" },
            {
                text: "Uninstall",
                style: "destructive",
                onPress: () => {
                    router.back();
                    void pluginAct(m, `uninstall:${pl.id}`, { action: "uninstall", id: pl.id });
                },
            },
        ]);
    return (
        <SheetScroll title={pl.name}>
            <View style={{ paddingHorizontal: 20, gap: 14, paddingBottom: 14 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
                    <PluginMark plugin={pl} size={44} />
                    <View style={{ flex: 1, gap: 2 }}>
                        <T v="sub" tone="fg2" numberOfLines={2}>
                            {[pl.author, (pl.installed?.version ?? pl.version) ? `version ${pl.installed?.version ?? pl.version}` : undefined].filter(Boolean).join(", ") || pl.marketplace}
                        </T>
                        <T v="meta" tone="fg3" numberOfLines={1}>
                            {cat.name} · {pl.marketplace}
                        </T>
                    </View>
                </View>
                {pl.description ? (
                    <T v="body" tone="fg2">
                        {pl.description}
                    </T>
                ) : null}
                {pl.installed ? (
                    <T v="sub" tone="fg3">
                        {countsText(pl.installed.counts) || "Nothing loads from it"}. {whereText(pl)}.
                    </T>
                ) : null}
                {pl.errors.map((e, i) => (
                    <T key={i} v="sub" tone="warn" selectable>
                        {e}
                    </T>
                ))}
                {pl.installed ? null : (
                    <>
                        <T v="sub" tone="fg3">
                            It can run commands on {m.name}.
                        </T>
                        <Button
                            kind="ink"
                            size="lg"
                            label="Install"
                            busy={busy === `install:${pl.id}`}
                            disabled={!!busy || !open}
                            onPress={() => void pluginAct(m, `install:${pl.id}`, { action: "install", id: pl.id, scope: "user" }).then((ok) => ok && router.back())}
                        />
                    </>
                )}
            </View>
            {pl.installed && !pl.orphaned ? (
                <Choice label="Update" icon={<RefreshCw size={20} color={p.fg2} />} onPress={() => (router.back(), void pluginAct(m, `update:${pl.id}`, { action: "update", id: pl.id }))} />
            ) : null}
            {pl.homepage ? <Choice label="Homepage" icon={<Globe size={20} color={p.fg2} />} onPress={() => void Linking.openURL(pl.homepage!)} /> : null}
            {pl.installed || pl.missing ? <Choice label="Uninstall" tone={p.danger} icon={<Trash2 size={20} color={p.danger} />} onPress={uninstall} /> : null}
        </SheetScroll>
    );
}
