// Pairing another Mac, from the list's Add: where to find its code, then the
// camera. (Servers come through the Mac they're added on.)

import { View } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Button } from "../ui/Button";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";
import { ScanLine } from "../ui/icons";

export default function Add() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    return (
        <View style={{ paddingBottom: insets.bottom + 16 }}>
            <SheetHeader title="Add a Mac" />
            <View style={{ paddingHorizontal: 28, paddingTop: 28, paddingBottom: 32, alignItems: "center" }}>
                <T v="body" tone="fg2" style={{ textAlign: "center" }}>
                    In Cavvy on your Mac, open Settings → Phone and scan the code.
                </T>
            </View>
            <View style={{ paddingHorizontal: 20 }}>
                <Button
                    kind="ink"
                    size="lg"
                    label="Scan code"
                    icon={<ScanLine size={19} color={p.inkFg} />}
                    onPress={() => {
                        router.back();
                        router.push("/pair");
                    }}
                />
            </View>
        </View>
    );
}
