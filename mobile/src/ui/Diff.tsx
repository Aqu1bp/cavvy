// A file's change as lines added and taken away: in a tool's details, and in an
// approval, so what you allow is what you saw. A well with the path and its
// counts on top; each line has its number, its sign in the colour of what it
// does, and the code, wrapped to the phone's width.

import { ScrollView, View } from "react-native";
import type { DiffLine, FileDiff } from "@shared/protocol";
import { Well } from "./Glass";
import { T } from "./Text";
import { font, hairline, mono, usePalette, type Palette } from "./theme";

/** What a change adds and takes away: "+18 −2", in the colours of what they do. */
export function Counts({ d, size = 13 }: { d: Pick<FileDiff, "added" | "removed">; size?: number }) {
    return (
        <T mono style={{ fontSize: size, lineHeight: 17 }}>
            {d.added ? (
                <T mono weight="500" tone="ok" style={{ fontSize: size, lineHeight: 17 }}>
                    +{d.added}
                </T>
            ) : null}
            {d.added && d.removed ? " " : ""}
            {d.removed ? (
                <T mono weight="500" tone="danger" style={{ fontSize: size, lineHeight: 17 }}>
                    −{d.removed}
                </T>
            ) : null}
        </T>
    );
}

/** The path and its counts. */
function DiffSummary({ d }: { d: FileDiff }) {
    const p = usePalette();
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, minHeight: 38, paddingLeft: 13, paddingRight: 13, borderBottomWidth: hairline, borderBottomColor: p.wellStroke }}>
            <T mono tone="fg2" numberOfLines={1} ellipsizeMode="head" style={{ flex: 1, fontSize: 12.5, lineHeight: 17 }}>
                {d.path}
            </T>
            <T mono style={{ fontSize: 13, lineHeight: 17 }}>
                {d.added ? (
                    <T mono weight="500" tone="ok" style={{ fontSize: 13, lineHeight: 17 }}>
                        +{d.added}
                    </T>
                ) : null}
                {d.added && d.removed ? " " : ""}
                {d.removed ? (
                    <T mono weight="500" tone="danger" style={{ fontSize: 13, lineHeight: 17 }}>
                        −{d.removed}
                    </T>
                ) : null}
            </T>
        </View>
    );
}

const CODE = { fontFamily: font.mono, fontSize: 12.5, lineHeight: 19 } as const;

/** One line of a diff: its number, its sign, the code. Shared with the diff reader (app/diff.tsx). */
export function DiffLineRow({ l, p, gutter = 34, both }: { l: DiffLine; p: Palette; gutter?: number; both?: boolean }) {
    const n = (l.t === "del" ? l.a : (l.b ?? l.a)) ?? "";
    const num = { textAlign: "right", paddingRight: 5, fontFamily: font.mono, fontSize: 10.5, lineHeight: 19, color: p.fg3, fontVariant: ["tabular-nums"] } as const;
    return (
        <View style={{ flexDirection: "row", backgroundColor: l.t === "add" ? p.addBg : l.t === "del" ? p.delBg : undefined }}>
            {both ? (
                <>
                    <T style={[num, { width: 29 }]}>{l.t === "add" ? "" : (l.a ?? "")}</T>
                    <T style={[num, { width: 29 }]}>{l.t === "del" ? "" : (l.b ?? "")}</T>
                </>
            ) : (
                <T style={[num, { width: gutter, paddingRight: 6 }]}>{n}</T>
            )}
            <T style={{ width: 15, textAlign: "center", fontFamily: mono("600").fontFamily, fontSize: 12.5, lineHeight: 19, color: l.t === "add" ? p.addFg : l.t === "del" ? p.delFg : p.fg3 }}>{l.t === "add" ? "+" : l.t === "del" ? "−" : ""}</T>
            <T selectable style={[CODE, { flex: 1, paddingRight: 12, color: p.fg }]}>
                {l.text || " "}
            </T>
        </View>
    );
}

/** `maxHeight`: past it the lines scroll (an approval keeps its buttons in reach). */
/** `bare`: no path and counts on top (an approval says them in its question, as the desktop's does). */
export function Diff({ d, maxHeight, bare }: { d: FileDiff; maxHeight?: number; bare?: boolean }) {
    const p = usePalette();
    const lines = (
        <View style={{ paddingVertical: 4 }}>
            {d.hunks.map((h, hi) => (
                <View key={hi}>
                    {hi ? <View style={{ height: hairline, backgroundColor: p.wellStroke, marginVertical: 4 }} /> : null}
                    {h.lines.map((l, li) => (
                        <DiffLineRow key={li} l={l} p={p} />
                    ))}
                </View>
            ))}
        </View>
    );
    return (
        <Well style={{ overflow: "hidden" }}>
            {bare ? null : <DiffSummary d={d} />}
            {d.note ? (
                <T v="small" tone="fg3" style={{ paddingHorizontal: 13, paddingVertical: 11 }}>
                    {d.note}
                </T>
            ) : maxHeight ? (
                <ScrollView style={{ maxHeight }} nestedScrollEnabled>
                    {lines}
                </ScrollView>
            ) : (
                lines
            )}
        </Well>
    );
}
