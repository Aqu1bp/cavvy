// A sheet's top: what it's about at the left, in the sheet's own size, and a
// round Close at the right (after anything the sheet offers there). The system
// draws the grabber over it.

import { ScrollView, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router } from "expo-router";
import { T } from "./Text";
import { Tap } from "./Tap";
import { usePalette } from "./theme";
import { GlassFill, LIQUID } from "./Glass";
import { ChevronLeft, X } from "./icons";

export const SHEET_TOP = 18;

/** A small round button in a sheet's header: Close, Back, and what the sheet offers beside them. */
export function SheetIcon({ label, onPress, children }: { label: string; onPress: () => void; children: React.ReactNode }) {
    const p = usePalette();
    return (
        <Tap accessibilityRole="button" accessibilityLabel={label} hitSlop={8} onPress={onPress} style={{ width: 32, height: 32, borderRadius: 16, alignItems: "center", justifyContent: "center", backgroundColor: LIQUID ? undefined : p.sheet2 }}>
            {LIQUID ? <GlassFill radius={16} interactive /> : null}
            {children}
        </Tap>
    );
}

/** `onBack`: the sheet is a step in: Back stands before the title. */
export function SheetHeader({ title, sub, onClose, onBack, right }: { title: string; sub?: string; onClose?: () => void; onBack?: () => void; right?: React.ReactNode }) {
    const p = usePalette();
    return (
        <View style={{ marginTop: SHEET_TOP, paddingLeft: onBack ? 16 : 20, paddingRight: 16, paddingTop: 6, paddingBottom: 10, flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
            {onBack ? (
                <SheetIcon label="Back" onPress={onBack}>
                    <ChevronLeft size={21} color={p.fg2} strokeWidth={2} style={{ marginLeft: -2 }} />
                </SheetIcon>
            ) : null}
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
            {right ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 32 }}>{right}</View> : null}
            <SheetIcon label="Close" onPress={onClose ?? (() => router.back())}>
                <X size={20} color={p.fg2} strokeWidth={2} />
            </SheetIcon>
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
