// The secrets you gave a session, by name (never their values), as the desktop's side panel lists them: its shell
// commands see each one until it's forgotten here.

import { useEffect } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openSession, say, type LiveSession } from "../state/app";
import { shallowArray, Store, useStore } from "../state/store";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { KeyRound, X } from "../ui/icons";

const NONE: string[] = [];
const CLOSED = new Store<LiveSession>({ loading: false });

export default function Secrets() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const s = openSession(decodeURIComponent(raw ?? ""));
    const listed = useStore(
        s?.store ?? CLOSED,
        (x) => x.view?.state.secrets,
        (a, b) => a === b || (!!a && !!b && shallowArray(a, b)),
    );
    const names = listed ?? NONE;
    useEffect(() => markShown("secrets sheet"), []);
    // The last one forgotten: nothing left to show.
    useEffect(() => {
        if (listed && !listed.length) router.back();
    }, [listed?.length === 0]);
    if (!s) return null;
    const forget = (name: string) => void s.machine.call("session.forgetSecret", { id: s.id, name }).catch((e: Error) => say(e.message || "Couldn't forget it", "error"));
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title="Secrets" />
            {names.map((name) => (
                <View key={name} style={{ minHeight: 60, flexDirection: "row", alignItems: "center", gap: 14, paddingLeft: 20, paddingRight: 8 }}>
                    <KeyRound size={19} color={p.fg2} strokeWidth={1.9} />
                    <View style={{ flex: 1, gap: 2 }}>
                        <T v="row" mono numberOfLines={1}>
                            {name}
                        </T>
                        <T v="meta" tone="fg3" numberOfLines={1}>
                            New shell commands see ${name}
                        </T>
                    </View>
                    <Tap
                        accessibilityRole="button"
                        accessibilityLabel={`Forget ${name}`}
                        haptic
                        onPress={() => forget(name)}
                        style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}
                    >
                        <X size={18} color={p.fg3} strokeWidth={2.2} />
                    </Tap>
                </View>
            ))}
        </View>
    );
}
