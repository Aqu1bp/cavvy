// A session in the list: at the left the mark of the agent that runs it, in a
// soft square; its title, and at the right when it last moved (a blue dot
// before it when it finished since you last looked); under it how it stands,
// in the desktop's words and colours, then its folder and its server. One
// that waits on you says what for in an amber inset under that. Swiped left,
// it offers Rename and Archive.

import { archiveSession } from "../control/actions";
import { memo, useRef } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import ReanimatedSwipeable, { type SwipeableMethods } from "react-native-gesture-handler/ReanimatedSwipeable";
import type { Interaction } from "@shared/protocol";
import { approvalQuestion } from "../../../gui/src/lib/approval";
import { ago } from "../../../gui/src/lib/format";
import { sessionStatus } from "../../../gui/src/lib/session-status";
import { firstAsk, machineById, openSession, peekSession, type LiveSession, type Row } from "../state/app";
import { Spinner } from "../transcript/Spinner";
import { ProviderIcon } from "../ui/ProviderIcon";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { font, hairline, radius, usePalette, type Palette } from "../ui/theme";
import { clock } from "../ui/useNow";
import { Store, useStore } from "../state/store";
import { AlertCircle, Archive, Check, CircleSlash, ClipboardList, KeyRound, ListChecks, LogIn, MessageCircleQuestion, PenLine, Pin, ShieldCheck, SquareTerminal } from "../ui/icons";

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

export const AVATAR = 36;
/** Where a row's text starts from the screen's edge: the margin, the mark, the gap. */
export const ROW_TEXT = 16 + AVATAR + 12;
const ACTION = 76;

/** The agent that runs it: its mark in a soft square. One without a mark gets a plain bot, never a letter. */
export function AgentTile({ model, size = AVATAR, dim }: { model?: string; size?: number; dim?: boolean }) {
    const p = usePalette();
    const provider = model?.split(":")[0];
    return (
        <View style={{ width: size, height: size, borderRadius: radius.tile, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center", opacity: dim ? 0.55 : 1 }}>
            <ProviderIcon id={provider ?? ""} size={Math.round(size * 0.53)} />
        </View>
    );
}

/** How a session stands, as one coloured word with its sign: the desktop's states. */
export function StateWord({ row, now }: { row: Row; now: number }) {
    const p = usePalette();
    const word = (color: string, sign: React.ReactNode, text: string) => (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
            {sign}
            <T v="sub" weight="500" style={{ color }}>
                {text}
            </T>
        </View>
    );
    if (row.status === "waiting") return word(p.warn, <View style={{ width: 7, height: 7, borderRadius: 3.5, backgroundColor: p.warn }} />, "Needs you");
    if (row.status === "running") return word(p.working, <Spinner size={12} color={p.working} />, sessionStatus(row, now)?.text ?? "Working");
    if (row.status === "error") return word(p.danger, <AlertCircle size={13} color={p.danger} strokeWidth={2.25} />, "Stopped");
    if (!row.messages) return null;
    if (row.stopped) return word(p.fg3, <CircleSlash size={12} color={p.fg3} strokeWidth={2.25} />, "Stopped");
    return word(row.settled ? p.fg3 : p.fg2, <Check size={13} color={p.ok} strokeWidth={2.5} />, "Done");
}

const ASK_ICON = { permission: ShieldCheck, question: MessageCircleQuestion, plan: ListChecks, secret: KeyRound, signin: LogIn, confirm: ClipboardList } as const;
const none = new Store<LiveSession>({ loading: true });

/** What the session waits on you for. Its own words when the phone already has the session; otherwise what kind of thing it is. */
function AskLine({ row, p }: { row: Row; p: Palette }) {
    const ask: Interaction | undefined = useStore(peekSession(row.key)?.store ?? none, (s) => firstAsk(s.view));
    const kind = ask?.kind ?? row.waitingKind;
    const Icon = kind === "permission" && ask?.kind === "permission" && ask.command ? SquareTerminal : kind ? ASK_ICON[kind] : ShieldCheck;
    let line: React.ReactNode = sessionStatus(row, 0)?.text ?? "Needs you";
    if (ask?.kind === "permission") {
        const q = approvalQuestion(ask);
        line = (
            <>
                {q.before}
                {q.code ? <T style={{ fontFamily: font.mono, fontSize: 12.5, lineHeight: 19, color: p.fg }}>{q.code}</T> : null}?
            </>
        );
    } else if (ask?.kind === "question") line = ask.question;
    else if (ask?.kind === "confirm") line = `${ask.title}?`;
    return (
        <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8, marginTop: 9, paddingVertical: 8, paddingHorizontal: 11, borderRadius: 11, backgroundColor: p.warnBg }}>
            <Icon size={15} color={p.warn} strokeWidth={2} style={{ marginTop: 2 }} />
            <T v="sub" tone="fg2" numberOfLines={2} style={{ flex: 1, lineHeight: 19 }}>
                {line}
            </T>
        </View>
    );
}

/** `first`: the top of its group, with no line above it. */
export const SessionRow = memo(function SessionRow({ row, unread, first }: { row: Row; unread: boolean; first?: boolean }) {
    const p = usePalette();
    const swipe = useRef<SwipeableMethods>(null);
    const m = machineById(row.machineId);
    const title = row.title || "Untitled";
    const status = useStore(clock, (now) => said(row, unread, now));
    const age = useStore(clock, (now) => ago(row.updatedAt, now));
    // By the minute: what the state's word shows ("Working 5m").
    const minute = useStore(clock, (now) => Math.floor(now / 60_000) * 60_000);
    const where = [row.projectName, m?.kind === "server" ? m.name : undefined].filter(Boolean).join(" · ");
    // A session waiting on you isn't archived from under its question (the desktop's rule too).
    const canArchive = row.status !== "waiting";
    const state = <StateWord row={row} now={minute} />;
    const stateShown = row.status !== "idle" || row.messages > 0;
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
                    style={{ flexDirection: "row", alignItems: "flex-start", gap: 12, paddingHorizontal: 16, paddingVertical: 12 }}
                >
                    {/* The line between rows, from where the text starts. */}
                    {first ? null : <View style={{ position: "absolute", top: 0, left: ROW_TEXT, right: 0, height: hairline, backgroundColor: p.line }} />}
                    <View style={{ marginTop: 2 }}>
                        <AgentTile model={row.model} dim={row.settled} />
                    </View>
                    <View style={{ flex: 1, minWidth: 0 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <T v="row" numberOfLines={1} weight={unread ? "600" : "500"} style={{ flexShrink: 1, color: row.settled ? p.fg2 : p.fg }}>
                                {title}
                            </T>
                            {/* Pinned: why it sits near the top. */}
                            {row.pinned ? <Pin size={13} color={p.fg4} strokeWidth={2} /> : null}
                            <View style={{ marginLeft: "auto", paddingLeft: 6, flexDirection: "row", alignItems: "center", gap: 6 }}>
                                {unread ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p.accent }} /> : null}
                                {row.status === "running" ? null : (
                                    <T v="meta" tone="fg3" style={{ fontVariant: ["tabular-nums"] }}>
                                        {age}
                                    </T>
                                )}
                            </View>
                        </View>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 6, marginTop: 2 }}>
                            {state}
                            <T v="sub" numberOfLines={1} style={{ flexShrink: 1, color: row.settled ? p.fg4 : p.fg3 }}>
                                {stateShown && where ? "·  " : ""}
                                {where}
                            </T>
                        </View>
                        {row.status === "waiting" ? <AskLine row={row} p={p} /> : null}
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
