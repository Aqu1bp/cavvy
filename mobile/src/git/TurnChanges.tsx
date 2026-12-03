// A finished turn's changed files, in a line at its end ("3 changed files
// +12 −3"), as the desktop's changes card under a turn: it opens the Changes
// sheet on that turn (its recorded snapshot; the uncommitted changes when it
// has none). Counted from the turn's own edits, so the line costs no request,
// and only those in the session's folder: the sheet shows its repository, not
// a plan the CLI kept in its own folder.

import { memo, useMemo } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import type { Turn } from "@shared/protocol";
import { plural } from "../../../gui/src/lib/format";
import { Arrive } from "../transcript/motion";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { Tile } from "../ui/Choice";
import { hairline, radius, usePalette } from "../ui/theme";
import { ChevronRight, FileDiff } from "../ui/icons";
import { countsText } from "./changes";
import { Counts } from "./FileRow";
import { edited, editedNames } from "./turn-edits";

export const TurnChanges = memo(function TurnChanges({ turn, sessionKey, cwd }: { turn: Turn; sessionKey: string; cwd?: string }) {
    const p = usePalette();
    const c = useMemo(() => edited(turn.blocks, cwd), [turn.blocks, cwd]);
    const names = useMemo(() => editedNames(turn.blocks, cwd), [turn.blocks, cwd]);
    if (!c.files) return null;
    const label = plural(c.files, "file");
    return (
        <Arrive>
            <Tap
                accessibilityRole="button"
                accessibilityLabel={[`${label} changed`, countsText(c.added, c.removed)].filter(Boolean).join(", ")}
                accessibilityHint="Shows the changes"
                onPress={() => router.push({ pathname: "/changes", params: { key: sessionKey, ...(turn.snapshotId !== undefined ? { turn: String(turn.snapshotId) } : {}) } })}
                style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingVertical: 12, paddingLeft: 12, paddingRight: 10, borderRadius: radius.card, borderWidth: hairline, borderColor: p.cardStroke, backgroundColor: p.card }}
            >
                <Tile>
                    <FileDiff size={19} color={p.fg2} strokeWidth={2} />
                </Tile>
                <View style={{ flex: 1, minWidth: 0, gap: 1 }}>
                    <View style={{ flexDirection: "row", alignItems: "baseline", gap: 9 }}>
                        <T weight="600" style={{ fontSize: 15.5, lineHeight: 21 }}>
                            {label}
                        </T>
                        <Counts added={c.added} removed={c.removed} v="code" mono />
                    </View>
                    <T mono tone="fg3" numberOfLines={1} style={{ fontSize: 12.5, lineHeight: 17 }}>
                        {names.join(", ")}
                    </T>
                </View>
                <ChevronRight size={18} color={p.fg4} strokeWidth={2} />
            </Tap>
        </Arrive>
    );
});
