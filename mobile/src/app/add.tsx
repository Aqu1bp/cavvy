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
            <View style={{ paddingHorizontal: 20, paddingTop: 2, paddingBottom: 20 }}>
                <T v="small" tone="fg2">
                    In Cavvy on your Mac, open Settings → Phone and scan the code.
                </T>
            </View>
            <View style={{ paddingHorizontal: 16 }}>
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
