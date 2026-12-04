// The first launch: nothing to show until the phone is paired with a Mac.

import { View } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button } from "../ui/Button";
import { Mark } from "../ui/Mark";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { QrCode } from "../ui/icons";
import { usePalette } from "../ui/theme";

const STEPS = ["Open Cavvy on your Mac", "Go to Settings, then Phone", "Scan the code it shows"];

export function Welcome() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    return (
        <Screen>
            <View style={{ flex: 1, justifyContent: "center", paddingHorizontal: 30, paddingBottom: 24 }}>
                <Mark size={56} />
                <T accessibilityRole="header" weight="600" style={{ fontSize: 34, lineHeight: 38, letterSpacing: -1.2, marginTop: 30, marginBottom: 12 }}>
                    Connect to your Mac
                </T>
                <T tone="fg2" style={{ fontSize: 17, lineHeight: 25 }}>
                    See what your agents are doing, answer what they ask, and start new work, from wherever you are.
                </T>
                <View style={{ marginTop: 36, gap: 14 }}>
                    {STEPS.map((s, i) => (
                        <View key={s} style={{ flexDirection: "row", alignItems: "center", gap: 13 }}>
                            <View style={{ width: 28, height: 28, borderRadius: 14, backgroundColor: p.fill1, alignItems: "center", justifyContent: "center" }}>
                                <T weight="600" tone="fg2" style={{ fontSize: 13.5, lineHeight: 18 }}>
                                    {i + 1}
                                </T>
                            </View>
                            <T v="row">{s}</T>
                        </View>
                    ))}
                </View>
            </View>
            <View style={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 6 }}>
                <Button kind="ink" size="lg" label="Scan code" icon={<QrCode size={20} color={p.inkFg} strokeWidth={2} />} onPress={() => router.push("/pair")} style={{ height: 56, borderRadius: 18 }} />
            </View>
        </Screen>
    );
}
