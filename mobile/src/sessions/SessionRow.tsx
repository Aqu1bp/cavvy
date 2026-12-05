// A session in the list: on a small line, the mark of the agent that runs it,
// where it runs, and at the right when it last moved (a blue dot before that
// when it finished since you last looked; "Working 5m" in blue while it works);
// under it the title; and when it waits on you, what for, in amber, in the
// desktop's words. Swiped left, it offers Rename and Archive.

import { archiveSession } from "../control/actions";
import { memo, useRef } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import ReanimatedSwipeable, { type SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { asking } from "../../../gui/src/lib/rail";
import { sessionStatus } from "../../../gui/src/lib/session-status";
import { meta, said } from "./said";
import { machineById, openSession, type Row } from "../state/app";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { clock } from "../ui/useNow";
import { useStore } from "../state/store";
import { Archive, PenLine, Pin } from "../ui/icons";
import { ProviderIcon } from "../ui/ProviderIcon";

export const sessionHref = (key: string) => `/session/${encodeURIComponent(key)}` as const;

/** Opens a session: its snapshot is asked for at the touch, so it's usually there by the time the screen is. */
export function goToSession(key: string) {
    router.push(sessionHref(key));
}

export function prefetch(key: string) {
    openSession(key);
}

export function rename(row: Row) {
    router.push({ pathname: "/pick", params: { kind: "rename", key: row.key } });
}

export function archive(row: Row) {
    const m = machineById(row.machineId);
    if (!m) return;
    // A session in a worktree of its own asks whether that goes too; the rest are archived at once, with Undo.
    void archiveSession(m, row.id, row.title);
}

/** The list's margin at both sides. */
export const EDGE = 20;
const ACTION = 76;

/** `first`: the top of its group, with no line above it. */
export const SessionRow = memo(function SessionRow({ row, unread, first }: { row: Row; unread: boolean; first?: boolean }) {
    const p = usePalette();
    const swipe = useRef<SwipeableMethods>(null);
    const m = machineById(row.machineId);
    const title = row.title || "Untitled";
    const status = useStore(clock, (now) => said(row, unread, now));
    const age = useStore(clock, (now) => meta(row, unread, now));
    // By the minute, as the desktop's row says it: "Working 5m".
    const working = useStore(clock, (now) => (row.status === "running" ? sessionStatus(row, Math.floor(now / 60_000) * 60_000)?.text : undefined));
    const where = [row.projectName, m?.kind === "server" ? m.name : undefined].filter(Boolean).join(" · ");
    // A session waiting on you isn't archived from under its question (the desktop's rule too).
    const canArchive = row.status !== "waiting";
    return (
        <ReanimatedSwipeable
            ref={swipe}
            friction={1.6}
            rightThreshold={36}
            overshootRight={false}
            renderRightActions={() => (
                // A screen reader gets these as the row's own actions (below), not as buttons hidden behind it.
                <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row" }}>
                    <Action
                        label={`Rename ${title}`}
                        word="Rename"
                        color={p.fill2}
                        onPress={() => {
                            swipe.current?.close();
                            rename(row);
                        }}
                    >
                        <PenLine size={20} color={p.fg} strokeWidth={2} />
                    </Action>
                    {canArchive ? (
                        <Action
                            label={`Archive ${title}`}
                            word="Archive"
                            color={p.fill3}
                            onPress={() => {
                                swipe.current?.close();
                                archive(row);
                            }}
                        >
                            <Archive size={20} color={p.fg} strokeWidth={2} />
                        </Action>
                    ) : null}
                </View>
            )}
        >
            {/* Solid under the row: its pressed fill is see-through, and the swipe's buttons wait behind it. */}
            <View style={{ backgroundColor: p.base }}>
                <Tap
                    feedback="fill"
                    hitSlop={0}
                    accessibilityRole="button"
                    accessibilityLabel={`${title}, ${status}${row.pinned ? ", pinned" : ""}${unread ? ", unread" : ""}`}
                    accessibilityActions={
                        canArchive
                            ? [
                                  { name: "rename", label: "Rename" },
                                  { name: "archive", label: "Archive" },
                              ]
                            : [{ name: "rename", label: "Rename" }]
                    }
                    onAccessibilityAction={(e) => (e.nativeEvent.actionName === "archive" ? archive(row) : rename(row))}
                    onPressIn={() => prefetch(row.key)}
                    onPress={() => goToSession(row.key)}
                    style={{ paddingHorizontal: EDGE, paddingTop: 12, paddingBottom: 13, gap: 3 }}
                >
                    {/* The line between rows, inset at both ends. */}
                    {first ? null : <View style={{ position: "absolute", top: 0, left: EDGE, right: EDGE, height: hairline, backgroundColor: p.line }} />}
                    {/* Where it runs, small, with when it last moved (or that it's working) at the right. */}
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                        <ProviderIcon id={row.model?.split(":")[0] ?? ""} size={13} />
                        <T v="meta" numberOfLines={1} style={{ flexShrink: 1, color: row.settled ? p.fg4 : p.fg3 }}>
                            {where}
                        </T>
                        <View style={{ marginLeft: "auto", paddingLeft: 8, flexDirection: "row", alignItems: "center", gap: 6 }}>
                            {row.pinned ? <Pin size={12} color={p.fg4} strokeWidth={2} /> : null}
                            {unread || (row.woke && row.status !== "waiting") ? <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: p.accent }} /> : null}
                            <T v="meta" weight={row.status === "running" ? "500" : undefined} style={{ fontVariant: ["tabular-nums"], color: row.status === "running" ? p.working : row.status === "error" ? p.danger : unread && row.status === "idle" && !row.stopped ? p.ok : p.fg3 }}>
                                {row.status === "running" ? (working ?? "Working") : row.status === "error" ? "Stopped" : unread && row.status === "idle" ? (row.stopped ? "Stopped" : "Done") : age}
                            </T>
                        </View>
                    </View>
                    <T numberOfLines={1} weight={unread ? "600" : "500"} style={{ fontSize: 17, lineHeight: 22, letterSpacing: -0.2, color: row.settled ? p.fg2 : p.fg }}>
                        {title}
                    </T>
                    {/* What it waits on you for, in the desktop's words. */}
                    {row.status === "waiting" ? (
                        <T v="sub" weight="500" numberOfLines={1} style={{ color: p.warn }}>
                            {asking(row)}
                        </T>
                    ) : null}
                </Tap>
            </View>
        </ReanimatedSwipeable>
    );
});

function Action({ label, word, color, onPress, children }: { label: string; word: string; color: string; onPress: () => void; children: React.ReactNode }) {
    return (
        <Tap accessibilityRole="button" accessibilityLabel={label} haptic hitSlop={0} onPress={onPress} style={{ width: ACTION, alignSelf: "stretch", alignItems: "center", justifyContent: "center", gap: 5, backgroundColor: color }}>
            {children}
            <T weight="500" style={{ fontSize: 12.5, lineHeight: 16 }}>
                {word}
            </T>
        </Tap>
    );
}
