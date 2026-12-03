// A session: its conversation, newest at the bottom, the message box docked
// under it, and what the agent waits on you for just above the message box,
// where a thumb reaches. A bar at the top has Back, the title with how the
// session stands and where it runs under it (it opens the menu), and the menu.
// Scrolled back a way, a round button takes you to the latest.

import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardChatScrollView, KeyboardStickyView } from "react-native-keyboard-controller";
import Animated, { FadeIn, FadeOut, LinearTransition, useSharedValue } from "react-native-reanimated";
import { MODE_LABELS, type Turn } from "@shared/protocol";
import { heldTurns } from "../../../../gui/src/lib/live-line";
import { firstAsk, holdSession, machineById, openSession, rowByKey, splitKey } from "../../state/app";
import { useStore } from "../../state/store";
import { AskCard } from "../../asks/AskCard";
import { Composer, type Sent } from "../../composer/Composer";
import { usePhase } from "../../sessions/MachinesPill";
import { TurnView } from "../../transcript/Turn";
import { OpenedAt } from "../../transcript/motion";
import { Glass } from "../../ui/Glass";
import { NAV, NavBar } from "../../ui/NavBar";
import { Screen } from "../../ui/Screen";
import { T } from "../../ui/Text";
import { Round } from "../../ui/Round";
import { BottomFade } from "../../ui/TopFade";
import { hairline, radius, usePalette } from "../../ui/theme";
import { ArrowDown, Ellipsis } from "../../ui/icons";
import { StateWord } from "../../sessions/SessionRow";
import { useNow } from "../../ui/useNow";
import { lookAt, markSeen } from "../../state/seen";
import { markShown } from "../../ui/perf";
import { useToastFloor } from "../../ui/Toast";
import { Button } from "../../ui/Button";
import { TrustCard } from "../../sessions/TrustCard";
import { SessionCards } from "../../control/SessionCards";
import { LiveWork } from "../../work/LiveWork";
import { Pip } from "../../panes/Pip";
import { FindBar } from "../../find/FindBar";
import { FindMarks, finding, retryScroll } from "../../find/marks";
import { GoalLine } from "../../goal/GoalLine";

/** Scrolled back further than this from the newest, you're reading: the view holds still (HOLD). */
const READING = 24;
const HOLD = { minIndexForVisible: 1 };

export default function SessionScreen() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const key = decodeURIComponent(raw ?? "");
    const s = useMemo(() => openSession(key), [key]);
    useEffect(() => (s ? holdSession(s) : undefined), [s]);
    if (!s) return <Gone />;
    return <Session s={s} sessionKey={key} />;
}

function Gone() {
    return (
        <Screen>
            <NavBar title="Session" />
            <View style={{ alignItems: "center", gap: 6, paddingTop: 72, paddingHorizontal: 44 }}>
                <T weight="600" style={{ fontSize: 17, lineHeight: 22, textAlign: "center" }}>
                    This session's machine isn't connected
                </T>
                <Button label="Back" onPress={() => router.back()} style={{ marginTop: 14 }} />
            </View>
        </Screen>
    );
}

function Session({ s, sessionKey }: { s: NonNullable<ReturnType<typeof openSession>>; sessionKey: string }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const live = useStore(s.store);
    const view = live.view;
    const row = rowByKey(sessionKey);
    const machine = machineById(splitKey(sessionKey).machineId)!;
    const phase = usePhase(machine);
    const header = insets.top + NAV + hairline;
    const [bottom, setBottom] = useState(120);
    useToastFloor(bottom);
    const extra = useSharedValue(0);
    const list = useRef<FlatList<Turn>>(null);
    const find = useStore(finding, (f) => (f?.key === sessionKey ? f : undefined));
    const openedAt = useRef(Date.now()).current;
    const awayRef = useRef(false);
    const [away, setAway] = useState(false);
    const readingRef = useRef(false);
    const [reading, setReading] = useState(false);
    /** On the way to the newest: not held meanwhile, or each bit of a reply arriving would stop the way there. */
    const going = useRef(false);
    const toLatest = () => {
        going.current = true;
        if (readingRef.current) setReading((readingRef.current = false));
        list.current?.scrollToOffset({ offset: 0, animated: true });
    };
    // Seen while it's open, and once more as you leave it (what came meanwhile was seen too).
    useEffect(() => {
        lookAt(sessionKey);
        return () => lookAt(undefined);
    }, [sessionKey]);
    // What comes while it's open is seen as it comes: the app may be closed from here, with no leaving to mark it.
    useEffect(() => markSeen(sessionKey), [sessionKey, row?.updatedAt]);
    useEffect(() => markShown(view ? "session" : "session (loading)", !view), [view !== undefined]);
    useEffect(() => {
        void s.machine.call("session.shown", { id: s.id }).catch(() => undefined);
        return () => void s.machine.call("session.shown", {}).catch(() => undefined);
    }, [s]);

    const turns = view?.turns ?? [];
    const held = useMemo(() => heldTurns(turns), [turns]);
    // A message just sent shows at once, as the turn it starts; that turn, once the machine has it, takes its place
    // (under the same key, so it doesn't come in twice). One that went to the queue instead leaves for the tray.
    const [pending, setPending] = useState<(Sent & { at: number; turns: number; queued: number }) | undefined>();
    const taken = useRef(new Map<string, string>());
    const newest = turns[turns.length - 1];
    const arrived = !!pending && (turns.length > pending.turns || (view?.state.queued.length ?? 0) > pending.queued);
    if (pending && turns.length > pending.turns && newest && !taken.current.has(newest.id)) taken.current.set(newest.id, `sent-${pending.at}`);
    useEffect(() => {
        if (arrived) setPending(undefined);
    }, [arrived]);
    useEffect(() => {
        if (!pending) return;
        // Nothing came of it (the machine took it some other way): the conversation shows what the machine says.
        const t = setTimeout(() => setPending((now) => (now === pending ? undefined : now)), 15_000);
        return () => clearTimeout(t);
    }, [pending]);
    const shownPending = pending && !arrived ? pending : undefined;
    useEffect(() => {
        if (shownPending) markShown("message shown", true);
    }, [shownPending]);
    const data = useMemo(() => {
        const r = [...turns].reverse();
        if (!shownPending) return r;
        const sent = {
            id: `sent-${shownPending.at}`,
            prompt: { text: shownPending.text, ...(shownPending.images ? { images: shownPending.images } : {}), ...(shownPending.files.length ? { files: shownPending.files.map((f) => ({ name: f.name })) } : {}) },
            blocks: [],
            status: "running",
            startedAt: shownPending.at,
        } as unknown as Turn;
        return [sent, ...r];
    }, [turns, shownPending]);
    const ask = firstAsk(view);
    // An answered ask leaves once the machine says so: that round trip is what the tap on it waited for.
    // A message sent shows as a turn of its own once the machine has it.
    const turnCount = view?.turns.length ?? 0;
    const lastCount = useRef(turnCount);
    useEffect(() => {
        if (turnCount > lastCount.current && lastCount.current > 0) markShown("sent");
        lastCount.current = turnCount;
    }, [turnCount]);
    const askId = ask?.id;
    const lastAsk = useRef(askId);
    useEffect(() => {
        if (lastAsk.current && lastAsk.current !== askId) markShown("answered");
        lastAsk.current = askId;
    }, [askId]);
    const title = view?.state.title || row?.title || "New session";
    const project = view?.state.projectName ?? row?.projectName ?? "";
    const where = [project, machine.kind === "server" ? machine.name : undefined].filter(Boolean).join(" · ");
    const sub = phase === "open" ? [where, view ? MODE_LABELS[view.state.mode].label : undefined].filter(Boolean).join(" · ") : (machine.status.get().problem?.message ?? "Connecting…");
    const now = useNow(30_000);
    const menu = () => router.push({ pathname: "/menu", params: { key: sessionKey } });
    // Its folder needs trusting again (the machine's Cavvy restarted after "Open without them"): asked before the
    // conversation shows, even one already loaded, since nothing can be sent until it's answered.
    const trustPath = live.errorCode === "needs_trust" ? (live.folder ?? row?.cwd) : undefined;
    const shown = trustPath ? undefined : view;

    return (
        <OpenedAt.Provider value={openedAt}>
            <FindMarks sessionKey={sessionKey}>
            <Screen>
                {shown ? (
                    <FlatList
                        ref={list}
                        data={data}
                        inverted
                        keyExtractor={(t: Turn) => taken.current.get(t.id) ?? t.id}
                        renderItem={({ item, index }) => <TurnView turn={item} state={shown.state} last={index === 0} held={held.has(item.id)} sessionKey={sessionKey} prevAt={data[index + 1]?.startedAt} />}
                        onScroll={(e) => {
                            const y = e.nativeEvent.contentOffset.y;
                            const away = y > 480;
                            if (away !== awayRef.current) setAway((awayRef.current = away));
                            if (going.current && y > READING) return;
                            going.current = false;
                            const reading = y > READING;
                            if (reading !== readingRef.current) setReading((readingRef.current = reading));
                        }}
                        onScrollBeginDrag={() => (going.current = false)}
                        // Scrolled back, what you're reading stays put while a reply grows or the message box changes
                        // height under it: held by the turn before the newest, so the newest growing moves the view
                        // with it. At the end, the newest shows as it comes.
                        maintainVisibleContentPosition={reading ? HOLD : undefined}
                        scrollEventThrottle={100}
                        renderScrollComponent={(props) => <KeyboardChatScrollView {...props} inverted extraContentPadding={extra} />}
                        contentContainerStyle={{ paddingTop: bottom + 14, paddingBottom: header + 4 }}
                        keyboardDismissMode="interactive"
                        keyboardShouldPersistTaps="handled"
                        onEndReached={() => void s.more().catch(() => undefined)}
                        onEndReachedThreshold={1.5}
                        onScrollToIndexFailed={(info) => retryScroll(list, info)}
                        initialNumToRender={6}
                        maxToRenderPerBatch={4}
                        windowSize={9}
                        ListEmptyComponent={<View />}
                        ListFooterComponent={shown.earlier ? <ActivityIndicator color={p.fg3} style={{ paddingVertical: 16 }} /> : undefined}
                    />
                ) : (
                    <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14 }}>
                        {trustPath ? (
                            <TrustCard machine={s.machine} path={trustPath} message={live.error} onDone={() => void s.load(true)} />
                        ) : live.error ? (
                            <>
                                <T v="small" tone="fg3" style={{ textAlign: "center", paddingHorizontal: 44 }}>
                                    {live.error}
                                </T>
                                <Button label="Try again" onPress={() => void s.load(true)} />
                            </>
                        ) : (
                            <ActivityIndicator color={p.fg3} />
                        )}
                    </View>
                )}
                {/* Find, from the menu or a message found on Home, takes the bar's place. */}
                {find && shown ? (
                    <FindBar key={find.n} s={s} list={list} data={data} top={insets.top} header={header} request={find} />
                ) : (
                    <View style={{ position: "absolute", top: 0, left: 0, right: 0 }}>
                        <NavBar
                            line
                            title={title}
                            onTitle={menu}
                            titleLabel={`${title}, ${sub}, session menu`}
                            sub={
                                <>
                                    {phase === "open" && row ? <StateWord row={row} now={now} /> : null}
                                    <T v="meta" tone={phase === "open" ? "fg3" : "warn"} numberOfLines={1} style={{ flexShrink: 1 }}>
                                        {phase === "open" && row && (row.status !== "idle" || row.messages > 0) ? "·  " : ""}
                                        {sub}
                                    </T>
                                </>
                            }
                            right={
                                <Round accessibilityLabel="Session menu" onPress={menu}>
                                    <Ellipsis size={24} color={p.fg} strokeWidth={2} />
                                </Round>
                            }
                        />
                    </View>
                )}
                {shown ? <LiveWork s={s} top={header} /> : null}
                {shown ? <Pip s={s} sessionKey={sessionKey} busy={shown.state.busy} last={shown.turns[shown.turns.length - 1]} top={header} bottom={bottom} /> : null}
                {shown ? (
                    <KeyboardStickyView offset={{ opened: insets.bottom - 6 }} style={{ position: "absolute", left: 0, right: 0, bottom: 0 }}>
                        {/* Over what's docked, not in it: coming and going, it moves nothing. */}
                        {away && !ask ? (
                            <Animated.View
                                entering={FadeIn.duration(140)}
                                exiting={FadeOut.duration(120)}
                                pointerEvents="box-none"
                                style={{ position: "absolute", left: 0, right: 14, bottom: "100%", paddingBottom: 10, alignItems: "flex-end" }}
                            >
                                <Round float size={40} accessibilityLabel="Latest" onPress={toLatest}>
                                    <ArrowDown size={18} color={p.fg2} strokeWidth={2} />
                                </Round>
                            </Animated.View>
                        ) : null}
                        {/* The page's tone runs out over the dock's top edge, so the conversation fades under it. */}
                        <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, bottom: "100%", height: 18 }}>
                            <BottomFade height={18} />
                        </View>
                        <View
                            style={{ paddingHorizontal: 10, paddingBottom: insets.bottom + 2, gap: 8, backgroundColor: p.base }}
                            onLayout={(e) => {
                                const h = e.nativeEvent.layout.height;
                                setBottom(h);
                                extra.value = 0;
                            }}
                        >
                            <SessionCards s={s} state={shown.state} last={shown.turns[shown.turns.length - 1]} />
                            {ask ? (
                                <Animated.View key={ask.id} entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)} layout={LinearTransition.duration(180)}>
                                    <Glass radius={radius.float} style={{ paddingHorizontal: 12, paddingTop: 13, paddingBottom: 12, borderColor: p.scheme === "dark" ? "#7a6241" : "#c4a875" }}>
                                        <AskCard ask={ask} machine={s.machine} sessionId={s.id} />
                                    </Glass>
                                </Animated.View>
                            ) : null}
                            {shown.state.goal && !ask ? <GoalLine sessionKey={sessionKey} goal={shown.state.goal} /> : null}
                            <Composer
                                s={s}
                                state={shown.state}
                                onSent={(m) => {
                                    if (m.turn) setPending({ ...m, at: Date.now(), turns: turns.length, queued: shown.state.queued.length });
                                    if (readingRef.current) toLatest();
                                }}
                                onFailed={() => setPending(undefined)}
                            />
                        </View>
                    </KeyboardStickyView>
                ) : null}
            </Screen>
            </FindMarks>
        </OpenedAt.Provider>
    );
}
