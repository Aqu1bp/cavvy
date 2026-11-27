// A file's change as lines added and taken away: in a tool's details, and in an
// approval, so what you allow is what you saw.

import { ScrollView, View } from "react-native";
import type { FileDiff } from "@shared/protocol";
import { Well } from "./Glass";
import { T } from "./Text";
import { font, usePalette } from "./theme";

/** The path and its counts. */
function DiffSummary({ d }: { d: FileDiff }) {
    return (
        <T v="small" mono tone="fg2" numberOfLines={1}>
            {d.path}
            {"  "}
            <T v="small" mono tone="ok">
                +{d.added}
            </T>{" "}
            <T v="small" mono tone="danger">
                −{d.removed}
            </T>
        </T>
    );
}

/** `maxHeight`: past it the lines scroll (an approval keeps its buttons in reach). */
export function Diff({ d, maxHeight }: { d: FileDiff; maxHeight?: number }) {
    const p = usePalette();
    const lines = (
        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
            <View style={{ paddingVertical: 6, minWidth: "100%" }}>
                {d.hunks.map((h, hi) => (
                    <View key={hi} style={{ marginTop: hi ? 8 : 0 }}>
                        {h.lines.map((l, li) => (
                            <T
                                key={li}
                                selectable
                                style={{ fontFamily: font.mono, fontSize: 12, lineHeight: 18, paddingHorizontal: 10, color: l.t === "add" ? p.addFg : l.t === "del" ? p.delFg : p.fg2, backgroundColor: l.t === "add" ? p.addBg : l.t === "del" ? p.delBg : "transparent" }}
                            >
                                {l.t === "add" ? "+ " : l.t === "del" ? "− " : "  "}
                                {l.text}
                            </T>
                        ))}
                    </View>
                ))}
            </View>
        </ScrollView>
    );
    return (
        <View style={{ gap: 6 }}>
            <DiffSummary d={d} />
            {d.note ? (
                <T v="small" tone="fg3">
                    {d.note}
                </T>
            ) : (
                <Well style={{ overflow: "hidden" }}>{maxHeight ? <ScrollView style={{ maxHeight }} nestedScrollEnabled>{lines}</ScrollView> : lines}</Well>
            )}
        </View>
    );
}
