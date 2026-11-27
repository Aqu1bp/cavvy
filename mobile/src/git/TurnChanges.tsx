// A finished turn's changed files, in a line at its end ("3 changed files
// +12 −3"), as the desktop's changes card under a turn: it opens the Changes
// sheet on that turn (its recorded snapshot; the uncommitted changes when it
// has none). Counted from the turn's own edits, so the line costs no request,
// and only those in the session's folder: the sheet shows its repository, not
// a plan the CLI kept in its own folder.

import { memo, useMemo } from "react";
import { router } from "expo-router";
import type { Turn } from "@shared/protocol";
import { plural } from "../../../gui/src/lib/format";
import { Arrive } from "../transcript/motion";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { ChevronRight, FileDiff } from "../ui/icons";
import { countsText } from "./changes";
import { Counts } from "./FileRow";
import { edited } from "./turn-edits";

export const TurnChanges = memo(function TurnChanges({ turn, sessionKey, cwd }: { turn: Turn; sessionKey: string; cwd?: string }) {
    const p = usePalette();
    const c = useMemo(() => edited(turn.blocks, cwd), [turn.blocks, cwd]);
    if (!c.files) return null;
    const label = plural(c.files, "changed file");
    return (
        <Arrive>
            <Tap
                accessibilityRole="button"
                accessibilityLabel={[label, countsText(c.added, c.removed)].filter(Boolean).join(", ")}
                accessibilityHint="Shows the changes"
                onPress={() => router.push({ pathname: "/changes", params: { key: sessionKey, ...(turn.snapshotId !== undefined ? { turn: String(turn.snapshotId) } : {}) } })}
                style={{ flexDirection: "row", alignItems: "center", gap: 10, alignSelf: "flex-start", minHeight: 36, paddingRight: 10 }}
            >
                <FileDiff size={19} color={p.fg3} strokeWidth={1.8} />
                <T v="sub" tone="fg3" numberOfLines={1} style={{ flexShrink: 1 }}>
                    {label}
                </T>
                <Counts added={c.added} removed={c.removed} />
                <ChevronRight size={17} color={p.fg3} strokeWidth={2} />
            </Tap>
        </Arrive>
    );
});
