// One of a Mac's servers, from Settings → Servers: Update (when its Cavvy is
// behind the Mac's), Stop Cavvy there, or Remove it from the Mac (with Undo:
// the Mac can put it back).

import { useEffect } from "react";
import { Alert, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ServerSummary } from "@shared/protocol";
import { say } from "../../state/app";
import { useStore } from "../../state/store";
import { errorText, keep, useKept, useMachine } from "../../settings/data";
import { updateServer, updatingServers } from "../../settings/servers";
import { Choice } from "../../ui/Choice";
import { markShown } from "../../ui/perf";
import { SheetHeader } from "../../ui/Sheet";
import { T } from "../../ui/Text";
import { usePalette } from "../../ui/theme";
import { CircleX, RefreshCw, Trash2 } from "../../ui/icons";

export default function ServerSheet() {
    const { id, name } = useLocalSearchParams<{ id: string; name: string }>();
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const m = useMachine(id);
    const list = useKept<ServerSummary[]>(m, "servers");
    const s = list?.find((x) => x.name === name);
    const updating = useStore(updatingServers, (all) => all.includes(name ?? ""));
    useEffect(() => markShown("server sheet"), []);
    if (!m || !s)
        return (
            <View style={{ paddingBottom: insets.bottom + 12 }}>
                <SheetHeader title={name ?? "Server"} />
            </View>
        );
    const refresh = () =>
        m
            .call("servers.list", {})
            .then((r) => keep(`${m.id}|servers`, r.servers))
            .catch(() => undefined);
    const stop = () =>
        Alert.alert(`Stop Cavvy on ${s.name}?`, "Sessions working there stop.", [
            { text: "Cancel", style: "cancel" },
            {
                text: "Stop",
                style: "destructive",
                onPress: () => {
                    router.back();
                    void m
                        .call("servers.stop", { name: s.name }, 60_000)
                        .then(() => say(`Stopped Cavvy on ${s.name}`))
                        .catch((e) => say(errorText(e), "error"));
                },
            },
        ]);
    // It can be put back, so nothing is asked first. (A rented machine stays rented.)
    const remove = () => {
        router.back();
        void m
            .call("servers.remove", { name: s.name }, 60_000)
            .then(() => {
                void refresh();
                say(s.rented ? `Removed ${s.name}. Its server still runs.` : `Removed ${s.name}`, "info", {
                    label: "Undo",
                    run: async () => {
                        await m.call("servers.restore", { name: s.name }, 60_000);
                        void refresh();
                    },
                });
            })
            .catch((e) => say(errorText(e), "error"));
    };
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title={s.name} />
            <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingBottom: 10 }}>
                {[s.destination, s.cost].filter(Boolean).join(" · ")}
            </T>
            {s.behind || updating ? (
                <Choice
                    label={updating ? `Updating ${s.name}…` : "Update Cavvy there"}
                    icon={<RefreshCw size={20} color={p.fg2} />}
                    onPress={() => {
                        router.back();
                        void updateServer(m, s.name, false, () => void refresh());
                    }}
                />
            ) : null}
            <Choice label="Stop Cavvy there" icon={<CircleX size={20} color={p.fg2} />} onPress={stop} />
            <Choice label="Remove" tone={p.danger} icon={<Trash2 size={20} color={p.danger} />} onPress={remove} />
        </View>
    );
}
