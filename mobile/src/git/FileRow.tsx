// A changed file in a list: its name, its folder (and what's unusual about its
// change: new, deleted, renamed from…), and its lines added and taken away.

import { memo } from "react";
import { View } from "react-native";
import { CHANGE_WORD, dirOf, nameOf } from "../../../gui/src/lib/inspector";
import { T, type TProps } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { changeOf, countsText, type Row } from "./changes";
import type { Palette } from "../ui/theme";

/** "+12 −3", each side in its colour, only the sides that changed. */
export function Counts({ added, removed, v = "meta", mono = true }: { added?: number; removed?: number; v?: TProps["v"]; mono?: boolean }) {
    if (!added && !removed) return null;
    const size = v === "code" ? { fontSize: 13.5, lineHeight: 18 } : { fontSize: 13, lineHeight: 17 };
    return (
        <T v={v} mono={mono} style={size} accessibilityLabel={countsText(added, removed)}>
            {added ? (
                <T v={v} mono={mono} weight="500" tone="ok" style={size}>
                    +{added.toLocaleString()}
                </T>
            ) : null}
            {added && removed ? " " : null}
            {removed ? (
                <T v={v} mono={mono} weight="500" tone="danger" style={size}>
                    −{removed.toLocaleString()}
                </T>
            ) : null}
        </T>
    );
}

/** What the file is, when its change word doesn't say: "Symbolic link", "Renamed from …". */
export function fileTag(f: Row): string | undefined {
    if (f.kind === "link") return "Symbolic link";
    if (f.filter) return `Filter: ${f.filter}`;
    if (f.kind === "submodule") return "Submodule";
    if (f.kind === "repo") return "Repository";
    if (f.kind === "folder") return "Folder";
    return changeOf(f) === "renamed" && f.from ? `Renamed from ${f.from}` : undefined;
}

/** The line under a file's name: its folder, and what's unusual about its change. */
export function fileDetail(f: Row): string {
    const tag = fileTag(f);
    const ch = changeOf(f);
    return [dirOf(f.path).replace(/\/$/, ""), tag ?? CHANGE_WORD[ch]].filter(Boolean).join(" · ");
}

export const FileRow = memo(function FileRow({ f, onOpen }: { f: Row; onOpen: (f: Row) => void }) {
    const detail = fileDetail(f);
    return (
        <Tap
            feedback="fill"
            accessibilityRole="button"
            accessibilityLabel={[f.path, CHANGE_WORD[changeOf(f)], countsText(f.added, f.removed)].filter(Boolean).join(", ")}
            onPress={() => onOpen(f)}
            style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, minHeight: 56, paddingVertical: 8 }}
        >
            <View style={{ flex: 1, gap: 1 }}>
                <T v="row" numberOfLines={1}>
                    {nameOf(f.path)}
                </T>
                {detail ? (
                    <T v="meta" tone="fg3" numberOfLines={1}>
                        {detail}
                    </T>
                ) : null}
            </View>
            <Counts added={f.added} removed={f.removed} />
        </Tap>
    );
});

/** A piece's label over its lines ("Turn 2", "On feature/x"), with its counts. */
export function PieceLabel({ label, added, removed, p }: { label: string; added: number; removed: number; p: Palette }) {
    return (
        <View accessible accessibilityLabel={[label, countsText(added, removed)].filter(Boolean).join(", ")} style={{ flexDirection: "row", alignItems: "center", gap: 8, backgroundColor: p.fill1, paddingVertical: 6, paddingLeft: 16, paddingRight: 16 }}>
            <T v="meta" weight="600" tone="fg2" numberOfLines={1} style={{ flexShrink: 1 }}>
                {label}
            </T>
            <Counts added={added} removed={removed} />
        </View>
    );
}
