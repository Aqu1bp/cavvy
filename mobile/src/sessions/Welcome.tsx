// The first launch: nothing to show until the phone is paired with a Mac.

import { View } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button } from "../ui/Button";
import { Mark } from "../ui/Mark";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { ScanLine } from "../ui/icons";
import { usePalette } from "../ui/theme";

export function Welcome() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    return (
        <Screen>
            <View style={{ flex: 1, justifyContent: "center", paddingHorizontal: 28, gap: 14 }}>
                <Mark size={44} />
                <T v="title" style={{ fontSize: 28, lineHeight: 34, fontWeight: "700", marginTop: 10 }}>
                    Connect to your Mac
                </T>
                <T v="body" tone="fg2">
                    In Cavvy on your Mac, open Settings → Phone.
                </T>
            </View>
            <View style={{ paddingHorizontal: 20, paddingBottom: insets.bottom + 16 }}>
                <Button kind="ink" size="lg" label="Scan code" icon={<ScanLine size={19} color={p.inkFg} />} onPress={() => router.push("/pair")} />
            </View>
        </Screen>
    );
}
