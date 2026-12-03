// One machine, as a sheet: how it stands and, when it needs you, what fixes
// it; its sessions alone in the list; and, for a Mac, Forget. Settings opens it
// for a server still being set up (a machine that's here has its own page).

import { useEffect, useSyncExternalStore } from "react";
import { Alert, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Machine } from "../state/machine";
import { configs, forgetMac, type MacConfig, type ServerConfig } from "../state/registry";
import { machineById, say } from "../state/app";
import { useStore } from "../state/store";
import { phaseColor } from "../sessions/MachinesPill";
import { listFilter } from "../sessions/filter";
import { Button } from "../ui/Button";
import { Choice } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";
import { List, Trash2 } from "../ui/icons";

const WORDS = { open: "Connected", connecting: "Connecting…", retrying: "Reconnecting…", "needs-you": "", off: "Off" } as const;

/** Forgotten on both sides when the Mac can be told: it stops listing this phone and takes its key off the servers. */
export function askForget(mac: MacConfig) {
    Alert.alert(`Forget ${mac.name}?`, "To connect again, you'll scan its code.", [
        { text: "Cancel", style: "cancel" },
        {
            text: "Forget",
            style: "destructive",
            onPress: () => {
                router.back();
                void forgetMac(mac).then((told) => say(told ? `Forgot ${mac.name}` : "Also remove this phone on your Mac"));
            },
        },
    ]);
}

export default function MachineSheet() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const insets = useSafeAreaInsets();
    const cfg = useStore(configs, (all) => all.find((c) => c.id === id));
    const m = machineById(id ?? "");
    useEffect(() => markShown("machine"), []);
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title={m?.name ?? cfg?.name ?? "Machine"} />
            {m ? <Live m={m} mac={cfg?.kind === "mac" ? cfg : undefined} /> : cfg?.kind === "server" ? <Pending c={cfg} /> : null}
        </View>
    );
}

function Live({ m, mac }: { m: Machine; mac?: MacConfig }) {
    const p = usePalette();
    const st = useSyncExternalStore(m.status.subscribe, m.status.get);
    const said =
        st.phase === "needs-you" || (st.phase === "retrying" && st.attempt > 1)
            ? (st.problem?.message ?? WORDS[st.phase])
            : st.phase === "open" && st.via
              ? `Connected through ${st.via}`
              : WORDS[st.phase];
    const fix = st.phase === "needs-you" || st.phase === "retrying";
    return (
        <View>
            <View style={{ paddingHorizontal: 20, paddingTop: 10, paddingBottom: 18, gap: 14 }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                    <View style={{ width: 9, height: 9, borderRadius: 5, backgroundColor: phaseColor(p, st.phase) }} />
                    <T v="body" tone={st.phase === "needs-you" ? "danger" : "fg2"} style={{ flex: 1 }}>
                        {said}
                    </T>
                </View>
                {fix ? (
                    <Button
                        kind="ink"
                        label={st.problem?.fix ?? "Try again"}
                        onPress={() => {
                            if (st.problem?.code === "signed-out" || st.problem?.code === "unpaired") {
                                router.back();
                                router.push("/pair");
                            } else m.retry();
                        }}
                    />
                ) : null}
            </View>
            <Choice
                label="Show only its sessions"
                icon={<List size={20} color={p.fg2} />}
                onPress={() => {
                    listFilter.set((f) => ({ ...f, machineId: m.id }));
                    // Home is where they're listed: back to it, from wherever in Settings this was opened.
                    router.dismissAll();
                }}
            />
            {mac ? <Choice label="Forget" tone={p.danger} icon={<Trash2 size={20} color={p.danger} />} onPress={() => askForget(mac)} /> : null}
        </View>
    );
}

function Pending({ c }: { c: ServerConfig }) {
    return (
        <T v="body" tone={c.state === "failed" ? "danger" : "fg2"} style={{ paddingHorizontal: 20, paddingTop: 10, paddingBottom: 18 }}>
            {c.problem ?? (c.state === "adding" ? "Being set up by your Mac…" : c.state === "unsupported" ? "Only through your Mac" : "Not set up for this phone")}
        </T>
    );
}
