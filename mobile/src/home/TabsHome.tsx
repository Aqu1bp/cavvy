// Home, with a tab bar as iOS's own apps now have it: Sessions and Settings in
// a small glass bar at the bottom left, a round + at the right for a new
// session. Sessions are one list (what needs you first, then what's pinned,
// then the latest), narrowed by a row of filters at the top. Settings is the
// phone's and each machine's settings, and where machines are added.
//
// A tab stays as it was once it has been opened: switching shows one and hides
// the other, so nothing is built again and the list keeps its place.

import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { ActivityIndicator, FlatList, ScrollView, StyleSheet, View } from "react-native";
import Animated, { useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Row } from "../state/app";
import { useStore } from "../state/store";
import { SessionRow } from "../sessions/SessionRow";
import { listFilter, STATUS_FILTERS } from "../sessions/filter";
import { SettingsList } from "../app/settings/index";
import { lift } from "../ui/Glass";
import { GLASS, Pane, Round, ROUND } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { BottomFade, TopFade } from "../ui/TopFade";
import { usePalette } from "../ui/theme";
import { Archive, List, Plus, Search, Settings, X } from "../ui/icons";
import { markShown } from "../ui/perf";
import { useToastFloor } from "../ui/Toast";
import { useHomeRows } from "./data";
import { SearchLayer } from "./SearchLayer";

const TABBAR = 62;
/** Inside the bar, round its items. */
const INSET = 4;
/** One tab's width: room for its word, as iOS sizes a bar of a few tabs to what's in it. */
const ITEM = 92;
type Tab = "sessions" | "settings";
const TABS: { id: Tab; label: string; icon: typeof List }[] = [
    { id: "sessions", label: "Sessions", icon: List },
    { id: "settings", label: "Settings", icon: Settings },
];

export function TabsHome() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const [tab, setTab] = useState<Tab>("sessions");
    // Built the first time it's shown, then kept.
    const [opened, setOpened] = useState<Record<Tab, boolean>>({ sessions: true, settings: false });
    const [searching, setSearching] = useState(false);
    const machineId = useStore(listFilter, (f) => f.machineId);
    useToastFloor(insets.bottom + 10 + TABBAR);
    useEffect(() => markShown("sessions"), []);
    const show = useCallback((t: Tab) => {
        setOpened((o) => (o[t] ? o : { ...o, [t]: true }));
        setTab(t);
    }, []);
    // A machine's page narrowed the list to its sessions ("Show only its sessions"): show them.
    useEffect(() => {
        if (machineId) show("sessions");
    }, [machineId, show]);
    const top = insets.top + 6;
    return (
        <Screen>
            <Shown on={tab === "sessions"}>
                <SessionsTab />
            </Shown>
            {opened.settings ? (
                <Shown on={tab === "settings"}>
                    <SettingsTab />
                </Shown>
            ) : null}
            <TopFade height={top + ROUND + 22} solid={top + ROUND - 6} />
            <View style={{ position: "absolute", top, left: 16, right: 16, height: ROUND, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <View pointerEvents="none" style={{ position: "absolute", left: 0, right: 0, alignItems: "center" }}>
                    <T v="title" accessibilityRole="header">
                        {tab === "sessions" ? "Sessions" : "Settings"}
                    </T>
                </View>
                {tab === "sessions" ? (
                    <>
                        <Round accessibilityLabel="Archived sessions" onPress={() => router.push("/archived")}>
                            <Archive size={20} color={p.fg2} strokeWidth={1.7} />
                        </Round>
                        <Round accessibilityLabel="Search sessions" onPress={() => setSearching(true)}>
                            <Search size={21} color={p.fg2} strokeWidth={1.8} />
                        </Round>
                    </>
                ) : null}
            </View>
            <BottomFade height={insets.bottom + TABBAR + 30} />
            <View style={{ position: "absolute", left: 16, right: 16, bottom: insets.bottom + 4, flexDirection: "row", alignItems: "center", justifyContent: "space-between" }}>
                <TabBar tab={tab} onChange={show} />
                <Tap
                    accessibilityRole="button"
                    accessibilityLabel="New session"
                    haptic
                    onPress={() => router.push("/new")}
                    style={[{ width: TABBAR, height: TABBAR, borderRadius: TABBAR / 2, backgroundColor: p.ink, alignItems: "center", justifyContent: "center" }, lift(p, 3)]}
                >
                    <Plus size={26} color={p.inkFg} strokeWidth={2.2} />
                </Tap>
            </View>
            {searching ? <SearchLayer onDone={() => setSearching(false)} /> : null}
        </Screen>
    );
}

/** A tab's page: there, or hidden from sight, touch and the screen reader while the other is shown. */
function Shown({ on, children }: { on: boolean; children: React.ReactNode }) {
    return (
        <View
            // A real view either way. Shown, it would otherwise be flattened away, and each switch would move every
            // view of both pages to a new parent: one frame of 50-60 ms as the highlight starts to slide.
            collapsable={false}
            pointerEvents={on ? "auto" : "none"}
            accessibilityElementsHidden={!on}
            importantForAccessibility={on ? "auto" : "no-hide-descendants"}
            style={[StyleSheet.absoluteFill, { opacity: on ? 1 : 0 }]}
        >
            {children}
        </View>
    );
}

/** The tabs in one glass bar; the chosen one's light slides to it. */
function TabBar({ tab, onChange }: { tab: Tab; onChange: (t: Tab) => void }) {
    const p = usePalette();
    const at = useSharedValue(TABS.findIndex((t) => t.id === tab));
    useEffect(() => {
        at.value = withSpring(
            TABS.findIndex((t) => t.id === tab),
            { damping: 22, stiffness: 260, mass: 0.8 },
        );
    }, [tab, at]);
    const light = useAnimatedStyle(() => ({ transform: [{ translateX: at.value * ITEM }] }));
    return (
        <View accessibilityRole="tablist" style={[{ height: TABBAR, borderRadius: TABBAR / 2, flexDirection: "row", alignItems: "center", padding: INSET }, GLASS ? null : lift(p, 2)]}>
            <Pane radius={TABBAR / 2} />
            <Animated.View pointerEvents="none" style={[{ position: "absolute", left: INSET, top: INSET, width: ITEM, height: TABBAR - INSET * 2, borderRadius: (TABBAR - INSET * 2) / 2, backgroundColor: p.sheet2 }, light]} />
            {TABS.map((t) => {
                const on = t.id === tab;
                const c = on ? p.fg : p.fg3;
                return (
                    <Tap
                        key={t.id}
                        accessibilityRole="tab"
                        accessibilityState={{ selected: on }}
                        accessibilityLabel={t.label}
                        onPress={() => onChange(t.id)}
                        style={{ width: ITEM, height: TABBAR - INSET * 2, alignItems: "center", justifyContent: "center", gap: 3 }}
                    >
                        <t.icon size={22} color={c} strokeWidth={1.8} />
                        {/* Its own line height: the body's 26 would sit the word low and push the icon up. */}
                        <T style={{ fontSize: 11, lineHeight: 13, fontWeight: "600", color: c }}>{t.label}</T>
                    </Tap>
                );
            })}
        </View>
    );
}

/** Every machine's sessions, narrowed by the filters above them. */
const SessionsTab = memo(function SessionsTab() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const { rows, unread, ms } = useHomeRows();
    const filter = useStore(listFilter);
    const onMachine = useMemo(() => (filter.machineId ? rows.filter((r) => r.machineId === filter.machineId) : rows), [rows, filter.machineId]);
    const counts = useMemo(() => Object.fromEntries(STATUS_FILTERS.map((f) => [f.id, onMachine.filter((r) => f.has(r, unread.has(r.key))).length])), [onMachine, unread]);
    const shown = useMemo(() => {
        const f = STATUS_FILTERS.find((x) => x.id === filter.status) ?? STATUS_FILTERS[0]!;
        const list = onMachine.filter((r) => f.has(r, unread.has(r.key)));
        // What waits on you leads, then what's pinned; the rest by when it last moved.
        const rank = (r: Row) => (r.status === "waiting" ? 0 : r.pinned ? 1 : 2);
        return [...list].sort((a, b) => rank(a) - rank(b) || b.updatedAt - a.updatedAt);
    }, [onMachine, unread, filter.status]);
    const machineName = filter.machineId ? ms.find((m) => m.machine.id === filter.machineId)?.machine.name : undefined;
    const pills = STATUS_FILTERS.filter((f) => f.id === "all" || f.id === filter.status || counts[f.id]);
    const connecting = ms.length > 0 && !rows.length && ms.some((m) => m.machine.status.get().phase !== "open");
    const renderItem = useCallback(({ item, index }: { item: Row; index: number }) => <SessionRow row={item} unread={unread.has(item.key)} first={index === 0} />, [unread]);
    return (
        <FlatList
            data={shown}
            keyExtractor={(r) => r.key}
            contentContainerStyle={{ paddingTop: insets.top + 6 + ROUND + 12, paddingBottom: insets.bottom + TABBAR + 40 }}
            ListHeaderComponent={
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 20, gap: 8, paddingBottom: 14 }}>
                    {machineName ? <Pill label={machineName} on onPress={() => listFilter.set((f) => ({ ...f, machineId: undefined }))} clear /> : null}
                    {pills.map((f) => (
                        <Pill key={f.id} label={f.id === "all" ? "All" : f.label} count={f.id === "all" ? undefined : counts[f.id]} on={filter.status === f.id} onPress={() => listFilter.set((x) => ({ ...x, status: f.id }))} />
                    ))}
                </ScrollView>
            }
            renderItem={renderItem}
            ListEmptyComponent={
                <View style={{ paddingHorizontal: 20, paddingTop: 12, flexDirection: "row", alignItems: "center", gap: 10 }}>
                    {connecting ? <ActivityIndicator color={p.fg3} /> : null}
                    <T v="sub" tone="fg3">
                        {connecting ? "Connecting…" : rows.length ? "None right now" : "No sessions yet"}
                    </T>
                </View>
            }
        />
    );
});

const SettingsTab = memo(function SettingsTab() {
    const insets = useSafeAreaInsets();
    return (
        <ScrollView contentContainerStyle={{ paddingTop: insets.top + 6 + ROUND + 18, paddingBottom: insets.bottom + TABBAR + 40 }}>
            <SettingsList />
        </ScrollView>
    );
});

/** A filter: the one in use filled with ink. `clear`: a narrowing that a tap takes off (a machine's). */
function Pill({ label, count, on, onPress, clear }: { label: string; count?: number; on: boolean; onPress: () => void; clear?: boolean }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            accessibilityLabel={clear ? `${label}, show every machine's` : count !== undefined ? `${label}, ${count}` : label}
            onPress={onPress}
            style={{ height: 36, paddingHorizontal: 15, borderRadius: 18, flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: on ? p.ink : p.sheet2 }}
        >
            <T v="sub" weight="500" style={{ color: on ? p.inkFg : p.fg2 }}>
                {label}
            </T>
            {count !== undefined ? <T v="sub" style={{ color: on ? p.inkFg : p.fg3, opacity: on ? 0.6 : 1 }}>{count}</T> : null}
            {clear ? <X size={15} color={p.inkFg} strokeWidth={2.2} style={{ marginRight: -4 }} /> : null}
        </Tap>
    );
}
