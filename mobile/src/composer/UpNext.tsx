// Up next: what you sent while the agent worked, on top of the box you wrote it
// in, in the order it goes. Each row says what it will do (join this turn at its
// next step, run after it, or wait for you after a restart); × takes it out,
// and a tap on it offers the rest (steer it in now, edit it, remove it).

import { ScrollView, View } from "react-native";
import { router } from "expo-router";
import type { SessionState } from "@shared/protocol";
import { queueRow } from "../../../gui/src/lib/queue";
import { splitComments } from "../../../gui/src/lib/review-comments";
import { plural } from "../../../gui/src/lib/format";
import type { OpenSession } from "../state/app";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { CirclePause, CornerDownRight, ListEnd, X } from "../ui/icons";
import { removeQueued } from "./queued";

const ROW = 40;

/** A queued message in a line: as typed, its review comments counted rather than spelled out. */
export function queuedLine(state: SessionState, i: number): string {
    const parts = splitComments(state.queued[i] ?? "");
    const comments = parts.comments.length ? plural(parts.comments.length, "review comment") : "";
    return [parts.text.trim(), comments].filter(Boolean).join(" · ") || state.queuedAttached?.[i] || "(empty)";
}

export function UpNext({ s, state }: { s: OpenSession; state: SessionState }) {
    const p = usePalette();
    if (!state.queued.length) return null;
    const rows = state.queueIds.map((id, i) => {
        const mode = state.queuedModes?.[i];
        const info = queueRow(mode, state.busy, state.queuedWhy?.[i]);
        const line = queuedLine(state, i);
        const attached = state.queued[i]?.trim() ? state.queuedAttached?.[i] : undefined;
        const Icon = mode === "held" ? CirclePause : mode === "steer" || mode === undefined ? CornerDownRight : ListEnd;
        return (
            <View key={id} style={{ height: ROW, flexDirection: "row", alignItems: "center" }}>
                <Tap
                    feedback="fill"
                    accessibilityRole="button"
                    accessibilityLabel={`${info.hint}: ${line}`}
                    onPress={() => router.push({ pathname: "/pick", params: { kind: "queued", key: s.key, qid: String(id) } })}
                    style={{ flex: 1, height: ROW, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 10, paddingRight: 4, borderRadius: 12 }}
                >
                    <Icon size={15} color={p.fg3} strokeWidth={2.1} />
                    <T v="small" numberOfLines={1} style={{ flex: 1 }}>
                        {line}
                    </T>
                    {attached ? (
                        <T v="tiny" tone="fg3" numberOfLines={1} style={{ maxWidth: 90 }}>
                            {attached}
                        </T>
                    ) : null}
                    <T v="tiny" tone={info.joining ? "fg2" : "fg3"} weight={info.joining ? "600" : undefined}>
                        {info.hint}
                    </T>
                </Tap>
                <Tap accessibilityRole="button" accessibilityLabel={`Remove “${line}”`} haptic hitSlop={2} onPress={() => void removeQueued(s, id)} style={{ width: 38, height: ROW, alignItems: "center", justifyContent: "center", borderRadius: 12 }}>
                    <X size={15} color={p.fg3} strokeWidth={2.2} />
                </Tap>
            </View>
        );
    });
    return (
        <View style={{ paddingHorizontal: 4, paddingTop: 4 }}>
            {rows.length > 3 ? <ScrollView style={{ maxHeight: ROW * 3.5 }}>{rows}</ScrollView> : rows}
            <View style={{ height: 0.5, backgroundColor: p.line, marginHorizontal: 10, marginTop: 4 }} />
        </View>
    );
}
