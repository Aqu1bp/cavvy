// A sub-agent's own view, as the desktop draws it (gui/src/components/Agents.tsx):
// what it was asked (as a prompt), what it did (its steps fold into "Worked
// for…", as a turn's do), what's under way, and what it reported. It takes no
// messages: where the message box would be, a bar says how it's doing and who
// runs it, with Stop while it can stop; what it waits on you for shows over it.

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, FlatList, View } from "react-native";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Animated, { FadeIn, FadeOut, LinearTransition } from "react-native-reanimated";
import type { AgentRun, Interaction, SessionState, Turn } from "@shared/protocol";
import { duration } from "../../../gui/src/lib/format";
import { shortModelRef } from "../../../gui/src/lib/tool-words";
import { agentProvider } from "../../../gui/src/lib/agent-marks";
import { runnerName, stopTarget } from "../../../gui/src/lib/background";
import { holdSession, openSession, rowByKey, type OpenSession } from "../state/app";
import { shallowArray, useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { AskCard } from "../asks/AskCard";
import { TurnView } from "../transcript/Turn";
import { OpenedAt } from "../transcript/motion";
import { Button } from "../ui/Button";
import { Glass, lift } from "../ui/Glass";
import { ProviderIcon } from "../ui/ProviderIcon";
import { Round, ROUND } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { TopFade } from "../ui/TopFade";
import { clock } from "../ui/useNow";
import { markShown } from "../ui/perf";
import { hairline, usePalette } from "../ui/theme";
import { Bot, ChevronLeft, CornerDownLeft } from "../ui/icons";
import { StopButton, statusColor } from "../work/Rows";
import { agentAsTurn, lastText, loadAgent, stopRow, useProviders, useWork } from "../work/state";

const live = (a: AgentRun) => a.status === "running" || a.status === "waiting";

/** How long it ran, or has been running. */
function elapsed(a: AgentRun, now: number): string {
    return duration(Math.max(0, (a.endedAt ?? (live(a) ? now : a.startedAt)) - a.startedAt)).replace(/^(\d+)ms$/, "0s");
}

function statusLine(a: AgentRun, now: number): string {
    switch (a.status) {
        case "running":
            return `Working · ${elapsed(a, now)}`;
        case "waiting":
            return "Waiting for you";
        case "done":
            return `Done in ${elapsed(a, now)}`;
        case "failed":
            return `Failed after ${elapsed(a, now)}`;
        case "stopped":
            return `Stopped after ${elapsed(a, now)}`;
    }
}

/** Whether agent `id` is `top`, or one of its own sub-agents (or theirs). */
function within(agents: readonly AgentRun[], id: string, top: string): boolean {
    let cur: string | undefined = id;
    for (let depth = 0; cur !== undefined && depth < 9; depth++) {
        if (cur === top) return true;
        cur = agents.find((x) => x.id === cur)?.parentId;
    }
    return false;
}

const NO_ASKS: Interaction[] = [];

export default function AgentScreen() {
    const { key: raw, agent } = useLocalSearchParams<{ key: string; agent: string }>();
    const key = decodeURIComponent(raw ?? "");
    const s = useMemo(() => openSession(key), [key]);
    useEffect(() => (s ? holdSession(s) : undefined), [s]);
    if (!s || !agent) return <Gone text="This session's machine isn't connected" />;
    return <AgentView s={s} agentId={agent} />;
}

function Gone({ text }: { text: string }) {
    return (
        <Screen style={{ alignItems: "center", justifyContent: "center", gap: 14, paddingHorizontal: 30 }}>
            <T v="small" tone="fg3" style={{ textAlign: "center" }}>
                {text}
            </T>
            <Button label="Back" onPress={() => router.back()} />
        </Screen>
    );
}

function AgentView({ s, agentId }: { s: OpenSession; agentId: string }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const openedAt = useRef(Date.now()).current;
    const a = useStore(s.store, (x) => x.view?.agents.find((y) => y.id === agentId));
    const loaded = useStore(s.store, (x) => x.view !== undefined);
    const sessionTitle = useStore(s.store, (x) => x.view?.state.title) || rowByKey(s.key)?.title || "the session";
    const parent = useStore(s.store, (x) => (a?.parentId ? x.view?.agents.find((y) => y.id === a.parentId) : undefined));
    const parentName = parent ? parent.description || "Sub-agent" : undefined;
    const phase = usePhase(s.machine);
    const online = phase === "open";
    const [problem, setProblem] = useState<string>();
    const [missing, setMissing] = useState(false);
    const [tries, setTries] = useState(0);
    useEffect(() => markShown(a && !a.partial ? "agent" : "agent (loading)", !a || !!a.partial), [a !== undefined && !a.partial]);

    // One the phone has only part of (its turn wasn't sent), or none of: its steps, instructions and report come now.
    const partial = !a || a.partial === true;
    useEffect(() => {
        if (!loaded || !partial || !online) return;
        setProblem(undefined);
        loadAgent(s, agentId)
            .then((r) => setMissing(!r))
            .catch((e: Error) => setProblem(e.message || "Couldn't load it"));
    }, [loaded, partial, online, agentId, tries]);

    // What it waits on you for (its own sub-agents' requests too): answered here as in the session.
    const asks = useStore(
        s.store,
        (x) => {
            const v = x.view;
            if (!v) return NO_ASKS;
            const mine = v.state.interactions.filter((i) => i.kind === "permission" && i.agentId !== undefined && within(v.agents, i.agentId, agentId));
            return mine.length ? mine : NO_ASKS;
        },
        shallowArray,
    );
    const busy = a ? live(a) : false;
    // The conversation's own drawing, told only what it reads of the session: whether it runs, and what it waits on.
    const turnState = useMemo(() => {
        const st = s.store.get().view?.state;
        return st ? ({ ...st, busy, activity: undefined, interactions: asks } as SessionState) : undefined;
    }, [busy, asks, loaded]);
    const turn = a && !(a.partial && !missing) ? agentAsTurn(a) : undefined;
    const result = a && !live(a) ? a.report?.trim() || lastText(a)?.text.trim() : undefined;

    const [bottom, setBottom] = useState(120);
    const header = insets.top + 6 + ROUND + 8;
    const sub = online ? (parentName ?? sessionTitle) : (s.machine.status.get().problem?.message ?? "Connecting…");
    const title = a?.description || "Sub-agent";
    const data = useMemo(() => (turn ? [turn] : []), [turn]);

    let body: React.ReactNode;
    if (!loaded || (!a && !missing && !problem))
        body = <Centered>{online || !loaded ? <ActivityIndicator color={p.fg3} /> : <T v="small" tone="fg3">{`${s.machine.name} isn't connected`}</T>}</Centered>;
    else if (!a && missing)
        body = (
            <Centered>
                <T v="small" tone="fg3">
                    This agent isn't available
                </T>
            </Centered>
        );
    else if (problem && !turn)
        body = (
            <Centered>
                <T v="small" tone="fg3" style={{ textAlign: "center" }}>
                    {problem}
                </T>
                <Button label="Try again" onPress={() => setTries((n) => n + 1)} />
            </Centered>
        );
    else if (!turn || !turnState) body = <Centered>{online ? <ActivityIndicator color={p.fg3} /> : <T v="small" tone="fg3">{`${s.machine.name} isn't connected`}</T>}</Centered>;
    else
        body = (
            <FlatList
                data={data}
                // What it waits on can change without the agent changing.
                extraData={turnState}
                inverted
                keyExtractor={(t: Turn) => t.id}
                renderItem={({ item }) => (
                    <View>
                        <TurnView turn={item} state={turnState} last held={false} sessionKey={s.key} />
                        {a?.replayed && !a.blocks.length && !a.partial ? (
                            <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingTop: 8 }}>
                                Its steps aren't kept once the session is reopened.
                            </T>
                        ) : null}
                        {result ? (
                            <Tap
                                accessibilityRole="button"
                                onPress={() => router.back()}
                                style={{ flexDirection: "row", alignItems: "center", gap: 8, alignSelf: "flex-start", minHeight: 40, marginHorizontal: 20, marginTop: 2 }}
                            >
                                <CornerDownLeft size={15} color={p.fg3} strokeWidth={2} />
                                <T v="sub" tone="fg3" numberOfLines={1} style={{ flexShrink: 1 }}>
                                    Report returned to{" "}
                                    <T v="sub" tone="accentText">
                                        {parentName ?? sessionTitle}
                                    </T>
                                </T>
                            </Tap>
                        ) : null}
                    </View>
                )}
                contentContainerStyle={{ paddingTop: bottom + 8, paddingBottom: header + 8 }}
                initialNumToRender={1}
            />
        );

    return (
        <OpenedAt.Provider value={openedAt}>
            <Screen>
                {body}
                <TopFade height={insets.top + 6 + ROUND + 36} solid={insets.top + 6 + ROUND - 4} />
                <View style={{ position: "absolute", top: insets.top + 6, left: 16, right: 16, height: ROUND, flexDirection: "row", alignItems: "center", gap: 10 }}>
                    <Round accessibilityLabel="Back" onPress={() => router.back()}>
                        <ChevronLeft size={24} color={p.fg} strokeWidth={2} style={{ marginLeft: -2 }} />
                    </Round>
                    <View style={{ flex: 1, alignItems: "center" }}>
                        <View
                            accessible
                            accessibilityRole="header"
                            accessibilityLabel={`${title}, ${sub}`}
                            style={[
                                {
                                    maxWidth: "100%",
                                    height: ROUND,
                                    borderRadius: ROUND / 2,
                                    paddingHorizontal: 20,
                                    justifyContent: "center",
                                    alignItems: "center",
                                    backgroundColor: p.ctl,
                                    borderWidth: hairline,
                                    borderColor: p.ctlStroke,
                                },
                                lift(p, 2),
                            ]}
                        >
                            <T v="small" weight="600" numberOfLines={1}>
                                {title}
                            </T>
                            <T v="tiny" tone={online ? "fg3" : "warn"} numberOfLines={1} style={{ fontSize: 12.5 }}>
                                {sub}
                            </T>
                        </View>
                    </View>
                    <View style={{ width: ROUND }} />
                </View>
                {a ? (
                    <View
                        style={{ position: "absolute", left: 0, right: 0, bottom: 0, paddingHorizontal: 10, paddingBottom: insets.bottom + 6, gap: 10 }}
                        onLayout={(e) => setBottom(e.nativeEvent.layout.height)}
                    >
                        {asks[0] ? (
                            <Animated.View key={asks[0].id} entering={FadeIn.duration(160)} exiting={FadeOut.duration(120)} layout={LinearTransition.duration(180)}>
                                <Glass radius={26} style={{ padding: 18, backgroundColor: p.sheet }}>
                                    <AskCard ask={asks[0]} machine={s.machine} sessionId={s.id} />
                                </Glass>
                            </Animated.View>
                        ) : null}
                        <Bar s={s} a={a} online={online} />
                    </View>
                ) : null}
            </Screen>
        </OpenedAt.Provider>
    );
}

function Centered({ children }: { children: React.ReactNode }) {
    return <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: 14, paddingHorizontal: 30 }}>{children}</View>;
}

/** Where the message box would be: how it's doing, who runs it, and Stop while it can stop. */
function Bar({ s, a, online }: { s: OpenSession; a: AgentRun; online: boolean }) {
    const p = usePalette();
    const busy = live(a);
    // Its time moves each second while it runs and this is in front.
    useFocusEffect(
        useCallback(() => {
            if (!busy) return;
            clock.set(Date.now());
            const t = setInterval(() => clock.set(Date.now()), 1000);
            return () => clearInterval(t);
        }, [busy]),
    );
    const line = useStore(clock, (now) => statusLine(a, now));
    const own = useStore(s.store, (x) => x.view?.state.model);
    const providers = useProviders(s.machine, online);
    const provider = agentProvider(a, own?.provider, s.store.get().view?.agents ?? []);
    const model = [a.model ? shortModelRef(a.model) : (own?.name ?? "Session model"), a.effort].filter(Boolean).join(" · ");
    const row = useWork(s).agents.find((r) => r.key === a.id);
    const target = row ? stopTarget(row) : undefined;
    const [stopping, setStopping] = useState(false);
    const tone = a.status === "waiting" ? "warn" : a.status === "failed" ? "danger" : a.status === "done" ? "ok" : "fg";
    return (
        <Glass radius={26} style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 60, paddingLeft: 16, paddingRight: target ? 6 : 16, paddingVertical: 8 }}>
            <View>
                {provider ? <ProviderIcon id={provider} name={runnerName({ provider }, providers)} size={22} /> : <Bot size={22} color={p.fg2} strokeWidth={2} />}
                <View style={{ position: "absolute", right: -4, bottom: -3, width: 10, height: 10, borderRadius: 5, backgroundColor: statusColor(p, a.status), borderWidth: 2, borderColor: p.ctl }} />
            </View>
            <View style={{ flex: 1, gap: 1 }}>
                <T v="small" weight="500" tone={tone} numberOfLines={1} style={{ fontVariant: ["tabular-nums"] }}>
                    {line}
                </T>
                <T v="meta" tone="fg3" numberOfLines={1}>
                    {model}
                </T>
            </View>
            {target ? (
                <StopButton
                    label="Stop this agent"
                    busy={stopping}
                    disabled={!online}
                    onPress={() => {
                        if (!row) return;
                        setStopping(true);
                        void stopRow(s, row).finally(() => setStopping(false));
                    }}
                />
            ) : null}
        </Glass>
    );
}
