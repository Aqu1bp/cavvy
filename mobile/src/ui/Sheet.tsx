// A sheet's top: what it's about at the left, in the sheet's own size, and a
// round Close at the right (after anything the sheet offers there). The system
// draws the grabber over it.

import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router } from "expo-router";
import { T } from "./Text";
import { Tap } from "./Tap";
import { usePalette } from "./theme";
import { X } from "./icons";

export const SHEET_TOP = 18;

export function SheetHeader({ title, sub, onClose, right }: { title: string; sub?: string; onClose?: () => void; right?: React.ReactNode }) {
    const p = usePalette();
    return (
        <View style={{ marginTop: SHEET_TOP, paddingLeft: 20, paddingRight: 16, paddingTop: 6, paddingBottom: 10, flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            <View style={{ flex: 1, minWidth: 0, paddingTop: 3 }}>
                <T v="h2" numberOfLines={2} accessibilityRole="header">
                    {title}
                </T>
                {sub ? (
                    <T v="small" tone="fg3" numberOfLines={2} ellipsizeMode="middle" style={{ marginTop: 2, fontSize: 14 }}>
                        {sub}
                    </T>
                ) : null}
            </View>
            {right ? <View style={{ flexDirection: "row", alignItems: "center", minHeight: 32 }}>{right}</View> : null}
            <Tap accessibilityRole="button" accessibilityLabel="Close" hitSlop={8} onPress={onClose ?? (() => router.back())} style={{ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: p.sheet2 }}>
                <X size={20} color={p.fg2} strokeWidth={2} />
            </Tap>
        </View>
    );
}

/** A tall sheet's content under its header: the header pinned at the top, on the sheet's colour, the rest scrolling under it. */
export function SheetScroll({ title, sub, children, bottom = 14, keyboard }: { title: string; sub?: string; children: React.ReactNode; bottom?: number; keyboard?: boolean }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    return (
        <ScrollView stickyHeaderIndices={[0]} keyboardShouldPersistTaps={keyboard ? "handled" : undefined} contentContainerStyle={{ paddingBottom: insets.bottom + bottom }}>
            <View style={{ backgroundColor: p.sheet }}>
                <SheetHeader title={title} sub={sub} />
            </View>
            {children}
        </ScrollView>
    );
}
