// A new loop in the session: what to run and how often. It's /loop, as typed
// on the desktop: it runs now, then every interval, for up to 7 days
// (src/agent/schedule.ts); the conversation says it started.

import { useEffect, useRef, useState } from "react";
import { View } from "react-native";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openSession, say } from "../state/app";
import { Button } from "../ui/Button";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, radius, usePalette } from "../ui/theme";

const EVERY = ["5m", "10m", "30m", "1h"] as const;

export default function LoopSheet() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const s = openSession(sessionKey);
    const text = useRef("");
    const [empty, setEmpty] = useState(true);
    const [every, setEvery] = useState<(typeof EVERY)[number]>("10m");
    const [busy, setBusy] = useState(false);
    useEffect(() => markShown("loop sheet"), []);
    const start = async () => {
        const prompt = text.current.trim();
        if (!s || !prompt || busy) return;
        setBusy(true);
        try {
            await s.machine.call("session.send", { id: s.id, text: `/loop ${every} ${prompt}` });
            router.back();
        } catch (e) {
            say((e as Error).message || "Couldn't start the loop", "error");
            setBusy(false);
        }
    };
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title="New loop" />
            <View style={{ paddingHorizontal: 20, paddingTop: 4, gap: 14 }}>
                <TextInput
                    autoFocus
                    multiline
                    onChangeText={(v) => {
                        text.current = v;
                        setEmpty(!v.trim());
                    }}
                    placeholder="What to run"
                    placeholderTextColor={p.fg3}
                    accessibilityLabel="What to run"
                    style={{
                        color: p.fg,
                        fontSize: 17,
                        minHeight: 88,
                        maxHeight: 160,
                        paddingHorizontal: 16,
                        paddingTop: 13,
                        paddingBottom: 13,
                        borderRadius: 20,
                        backgroundColor: p.sheet2,
                        borderWidth: hairline,
                        borderColor: p.lineStrong,
                        textAlignVertical: "top",
                    }}
                />
                <View accessibilityRole="radiogroup" accessibilityLabel="Every" style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                    <T v="sub" tone="fg3" style={{ marginRight: 6 }}>
                        Every
                    </T>
                    {EVERY.map((e) => {
                        const on = every === e;
                        return (
                            <Tap
                                key={e}
                                accessibilityRole="radio"
                                accessibilityLabel={e}
                                accessibilityState={{ selected: on }}
                                onPress={() => setEvery(e)}
                                style={{
                                    height: 38,
                                    minWidth: 52,
                                    paddingHorizontal: 14,
                                    borderRadius: radius.chip,
                                    alignItems: "center",
                                    justifyContent: "center",
                                    backgroundColor: on ? p.sheet2 : "transparent",
                                    borderWidth: hairline,
                                    borderColor: on ? p.lineStrong : p.line,
                                }}
                            >
                                <T v="meta" weight={on ? "600" : "500"} tone={on ? "fg" : "fg3"}>
                                    {e}
                                </T>
                            </Tap>
                        );
                    })}
                </View>
                <T v="meta" tone="fg3">
                    Runs now, then every {every}, for up to 7 days.
                </T>
                <Button kind="ink" size="lg" label="Start loop" busy={busy} disabled={empty || !s} onPress={() => void start()} />
            </View>
        </View>
    );
}
