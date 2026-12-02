// A session in the list, as a chat list shows a conversation: at the left the
// mark of the agent that runs it, ringed while it works (turning) or waits on
// you (amber); its title, and at the right when it last moved; under it how it
// stands in the desktop's words and colours, its folder and its server; a blue
// dot when it finished since you last looked. Swiped left, it offers Rename and
// Archive.

import { archiveSession } from "../control/actions";
import { memo, useRef } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import ReanimatedSwipeable, { type SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import { ago } from "../../../gui/src/lib/format";
import { sessionStatus } from "../../../gui/src/lib/session-status";
import { hasProviderIcon } from "../../../gui/src/lib/provider-marks";
import { machineById, openSession, type Row } from "../state/app";
import { Spinner } from "../transcript/Spinner";
import { ProviderIcon } from "../ui/ProviderIcon";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { clock } from "../ui/useNow";
import { useStore } from "../state/store";
import { Archive, Bot, PenLine, Pin } from "../ui/icons";

export const sessionHref = (key: string) => `/session/${encodeURIComponent(key)}` as const;

/** Opens a session: its snapshot is asked for at the touch, so it's usually there by the time the screen is. */
export function goToSession(key: string) {
    router.push(sessionHref(key));
}

export function prefetch(key: string) {
    openSession(key);
}

/** How it stands, in a word or two; at rest, when it last moved. */
export function said(row: Row, unread: boolean, now: number): string {
    if (row.status !== "idle") return sessionStatus(row, now)?.text ?? ago(row.updatedAt, now);
    return unread ? "Done" : ago(row.updatedAt, now);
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

export const AVATAR = 42;

/** The agent that runs it: its mark, ringed while it works (turning) or waits on you (amber). One without a mark gets a plain bot, never a letter. */
function Avatar({ row }: { row: Row }) {
    const p = usePalette();
    const provider = row.model?.split(":")[0];
    const ring = row.status === "waiting" ? p.warn : row.status === "error" ? p.danger : undefined;
    return (
        <View style={{ width: AVATAR + 8, height: AVATAR + 8, alignItems: "center", justifyContent: "center" }}>
            {row.status === "running" ? (
                <View style={{ position: "absolute" }}>
                    <Spinner size={AVATAR + 8} color={p.working} />
                </View>
            ) : ring ? (
                <View style={{ position: "absolute", width: AVATAR + 8, height: AVATAR + 8, borderRadius: (AVATAR + 8) / 2, borderWidth: 2, borderColor: ring }} />
            ) : null}
            <View style={{ width: AVATAR, height: AVATAR, borderRadius: AVATAR / 2, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center", opacity: row.settled ? 0.55 : 1 }}>
                {provider && hasProviderIcon(provider) ? <ProviderIcon id={provider} size={20} /> : <Bot size={20} color={p.fg3} strokeWidth={1.8} />}
            </View>
        </View>
    );
}

/** `first`: the top of its list, with no line above it. */
export const SessionRow = memo(function SessionRow({ row, unread, first }: { row: Row; unread: boolean; first?: boolean }) {
    const p = usePalette();
    const swipe = useRef<SwipeableMethods>(null);
    const m = machineById(row.machineId);
    const title = row.title || "Untitled";
    const status = useStore(clock, (now) => said(row, unread, now));
    const age = useStore(clock, (now) => ago(row.updatedAt, now));
    const live = row.status === "waiting" || row.status === "running" || row.status === "error";
    const tone = row.status === "waiting" ? p.warn : row.status === "running" ? p.working : p.danger;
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
                <View accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingLeft: 8, paddingRight: 16 }}>
                    <Action
                        label={`Rename ${title}`}
                        onPress={() => {
                            swipe.current?.close();
                            rename(row);
                        }}
                    >
                        <PenLine size={21} color={p.inkFg} strokeWidth={2} />
                    </Action>
                    {canArchive ? (
                        <Action
                            label={`Archive ${title}`}
                            onPress={() => {
                                swipe.current?.close();
                                archive(row);
                            }}
                        >
                            <Archive size={21} color={p.inkFg} strokeWidth={2} />
                        </Action>
                    ) : null}
                </View>
            )}
        >
            {/* Solid under the row: its pressed fill is see-through, and the swipe's buttons wait behind it. */}
            <View style={{ backgroundColor: p.base }}>
                <Tap
                    feedback="fill"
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
                    style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingLeft: 16, paddingRight: 20, paddingVertical: 9 }}
                >
                    <Avatar row={row} />
                    <View style={{ flex: 1, gap: 3 }}>
                        {/* The line between rows, from where the text starts, as iOS draws it. */}
                        {first ? null : <View style={{ position: "absolute", top: -9, left: 0, right: -20, height: hairline, backgroundColor: p.line }} />}
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <T v="row" numberOfLines={1} style={{ flex: 1, fontWeight: unread ? "600" : "500", color: row.settled ? p.fg2 : p.fg }}>
                                {title}
                            </T>
                            {/* Pinned: why it sits near the top. */}
                            {row.pinned ? <Pin size={13} color={p.fg4} strokeWidth={2} /> : null}
                            <T v="meta" tone="fg3">
                                {age}
                            </T>
                            {unread ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p.accent, marginLeft: 2 }} /> : null}
                        </View>
                        <T v="sub" numberOfLines={1} style={{ color: row.settled ? p.fg4 : p.fg3 }}>
                            {live ? <T v="sub" style={{ color: tone }}>{status}</T> : null}
                            {live && where ? " · " : ""}
                            {where}
                        </T>
                    </View>
                </Tap>
            </View>
        </ReanimatedSwipeable>
    );
});

function Action({ label, onPress, children }: { label: string; onPress: () => void; children: React.ReactNode }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={label}
            haptic
            onPress={onPress}
            style={{ width: 52, height: 52, borderRadius: 26, alignItems: "center", justifyContent: "center", backgroundColor: p.ink }}
        >
            {children}
        </Tap>
    );
}
