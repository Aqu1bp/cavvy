// A sheet's top: a round close button at the left and what the sheet is about,
// centred. The system draws the grabber over it.

import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router } from "expo-router";
import { T } from "./Text";
import { Tap } from "./Tap";
import { hairline, usePalette } from "./theme";
import { X } from "./icons";

export const SHEET_TOP = 18;

export function SheetHeader({ title, onClose, right }: { title: string; onClose?: () => void; right?: React.ReactNode }) {
    const p = usePalette();
    return (
        <View style={{ height: 52, marginTop: SHEET_TOP, marginBottom: 6, marginHorizontal: 16, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
            <Tap accessibilityRole="button" accessibilityLabel="Close" onPress={onClose ?? (() => router.back())} style={{ width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center", backgroundColor: p.sheet2, borderWidth: hairline, borderColor: p.ctlStroke }}>
                <X size={20} color={p.fg} strokeWidth={2} />
            </Tap>
            <View pointerEvents="none" style={{ position: "absolute", left: 56, right: 56, alignItems: "center" }}>
                <T v="title" numberOfLines={1} accessibilityRole="header">
                    {title}
                </T>
            </View>
            <View style={{ minWidth: 42, alignItems: "flex-end" }}>{right}</View>
        </View>
    );
}

/** A tall sheet's content under its header: the header pinned at the top, on the sheet's colour, the rest scrolling under it. */
export function SheetScroll({ title, children, bottom = 20, keyboard }: { title: string; children: React.ReactNode; bottom?: number; keyboard?: boolean }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    return (
        <ScrollView stickyHeaderIndices={[0]} keyboardShouldPersistTaps={keyboard ? "handled" : undefined} contentContainerStyle={{ paddingBottom: insets.bottom + bottom }}>
            <View style={{ backgroundColor: p.sheet }}>
                <SheetHeader title={title} />
            </View>
            {children}
        </ScrollView>
    );
}
