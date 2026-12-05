// A session in the list, as the desktop's sidebar lists it: at the left how it
// stands, as a small mark (amber dot when it needs you, a blue dot while it
// works, a tick when it's done, a green dot when it finished since you last
// looked); its title, and at the right when it last moved; under it, in amber,
// what it asks of you, or else its folder and its server. Swiped left, it
// offers Rename and Archive.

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
import { AlertCircle, Archive, Check, CircleSlash, PenLine, Pin } from "../ui/icons";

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

/** The status mark's column. */
const MARK = 14;
/** Where a row's text starts from the screen's edge: the margin, the mark, the gap. */
export const ROW_TEXT = 18 + MARK + 10;
const ACTION = 76;

/** How it stands, as the desktop's sidebar marks it. */
function StatusMark({ row, unread }: { row: Row; unread: boolean }) {
    const p = usePalette();
    const dot = (color: string) => <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;
    let mark: React.ReactNode = null;
    if (row.status === "waiting") mark = dot(p.warn);
    else if (row.status === "running") mark = dot(p.accent);
    else if (row.status === "error") mark = <AlertCircle size={13} color={p.danger} strokeWidth={2.25} />;
    else if (unread || row.woke) mark = dot(p.ok);
    else if (row.stopped && row.messages) mark = <CircleSlash size={12} color={p.fg3} strokeWidth={2.25} />;
    else if (row.messages) mark = <Check size={13} color={row.settled ? p.fg4 : p.ok} strokeWidth={2.5} />;
    return <View style={{ width: MARK, height: 22, alignItems: "center", justifyContent: "center" }}>{mark}</View>;
}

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
                    style={{ flexDirection: "row", alignItems: "flex-start", gap: 10, paddingLeft: 18, paddingRight: 16, paddingVertical: 11 }}
                >
                    {/* The line between rows, from where the text starts. */}
                    {first ? null : <View style={{ position: "absolute", top: 0, left: ROW_TEXT, right: 0, height: hairline, backgroundColor: p.line }} />}
                    <StatusMark row={row} unread={unread} />
                    <View style={{ flex: 1, minWidth: 0 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <T v="row" numberOfLines={1} weight={unread ? "600" : "500"} style={{ flexShrink: 1, color: row.settled ? p.fg2 : p.fg }}>
                                {title}
                            </T>
                            {/* Pinned: why it sits near the top. */}
                            {row.pinned ? <Pin size={13} color={p.fg4} strokeWidth={2} /> : null}
                            <View style={{ marginLeft: "auto", paddingLeft: 6, flexDirection: "row", alignItems: "center", gap: 6 }}>
                                {row.status === "running" ? null : (
                                    <T v="meta" tone="fg3" style={{ fontVariant: ["tabular-nums"] }}>
                                        {age}
                                    </T>
                                )}
                            </View>
                        </View>
                        <T v="sub" numberOfLines={1} style={{ marginTop: 1, color: row.status === "waiting" ? p.warn : row.status === "running" ? p.working : row.settled ? p.fg4 : p.fg3 }}>
                            {row.status === "waiting" ? asking(row) : row.status === "running" ? (working ?? where) : where}
                        </T>
                    </View>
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
