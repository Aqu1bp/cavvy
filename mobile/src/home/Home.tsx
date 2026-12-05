// Home: every machine's sessions, in one list. At the top the mark and the
// page's name, with Settings behind the gear; under them the filters (which
// machine, then how sessions stand). The list leads with what needs you, each
// saying what for, then what's pinned, then the rest by day. At the bottom,
// under the thumb: search, and the one filled button, New.

import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { FlatList, ScrollView, View } from "react-native";
import { Loading } from "../ui/Loading";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Row } from "../state/app";
import { useStore } from "../state/store";
import { SessionRow } from "../sessions/SessionRow";
import { listFilter, STATUS_FILTERS } from "../sessions/filter";
import { Button } from "../ui/Button";
import { Mark } from "../ui/Mark";
import { GLASS, Round } from "../ui/Round";
import { GlassFill } from "../ui/Glass";
import { BottomFade } from "../ui/TopFade";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { Archive, ChevronDown, ChevronRight, Laptop, Plus, Search, Server, Settings } from "../ui/icons";
import { markShown } from "../ui/perf";
import { useToastFloor } from "../ui/Toast";
import { useHomeRows } from "./data";
import { homeGroups, homeOrder } from "./groups";
import { SearchLayer } from "./SearchLayer";

/** The bar at the bottom: its controls' height, and the space over and under them. */
export const HOME_BAR = 48;
const BAR_TOP = 10;
const BAR_BOTTOM = 4;

type Head = { head: true; key: string; label: string; count: number; needs?: boolean };
type Item = Row | Head;

export function Home() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const [searching, setSearching] = useState(false);
    const bar = insets.bottom + BAR_BOTTOM + HOME_BAR + BAR_TOP;
    useToastFloor(bar);
    useEffect(() => markShown("sessions"), []);
    return (
        <Screen>
            <View style={{ paddingTop: insets.top }}>
                <View style={{ height: 54, flexDirection: "row", alignItems: "center", gap: 11, paddingLeft: 18, paddingRight: GLASS ? 14 : 6 }}>
                    <Mark size={24} />
                    <T v="h1" accessibilityRole="header" style={{ flex: 1 }}>
                        Sessions
                    </T>
                    <Round glass accessibilityLabel="Settings" onPress={() => router.push("/settings")}>
                        <Settings size={22} color={p.fg} strokeWidth={2} />
                    </Round>
                </View>
            </View>
            <Sessions floor={GLASS ? bar : 0} />
            {/* With iOS's glass the bar floats: the list runs on under it, fading out. */}
            <View style={[{ flexDirection: "row", gap: 10, paddingTop: BAR_TOP, paddingHorizontal: 16, paddingBottom: insets.bottom + BAR_BOTTOM }, GLASS ? { position: "absolute", left: 0, right: 0, bottom: 0 } : { borderTopWidth: hairline, borderTopColor: p.line, backgroundColor: p.base }]}>
                {GLASS ? <BottomFade height={bar} /> : null}
                <Tap accessibilityRole="search" accessibilityLabel="Search sessions" onPress={() => setSearching(true)} style={{ flex: 1, height: HOME_BAR, borderRadius: GLASS ? HOME_BAR / 2 : 14, backgroundColor: GLASS ? undefined : p.fill1, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: GLASS ? 16 : 13, paddingRight: 8 }}>
                    {GLASS ? <GlassFill radius={HOME_BAR / 2} interactive /> : null}
                    <Search size={19} color={p.fg3} strokeWidth={2} />
                    <T v="row" tone="fg3" numberOfLines={1}>
                        Search sessions
                    </T>
                </Tap>
                <Button kind="ink" haptic label="New" accessibilityLabel="New session" icon={<Plus size={20} color={p.inkFg} strokeWidth={2.25} />} onPress={() => router.push("/new")} style={{ paddingLeft: 13, paddingRight: 17, gap: 6, ...(GLASS ? { borderRadius: HOME_BAR / 2 } : null) }} />
            </View>
            {searching ? <SearchLayer onDone={() => setSearching(false)} /> : null}
        </Screen>
    );
}

/** Every machine's sessions, narrowed by the filters above them. */
const Sessions = memo(function Sessions({ floor }: { floor: number }) {
    const p = usePalette();
    const { rows, unread, ms } = useHomeRows();
    const filter = useStore(listFilter);
    const onMachine = useMemo(() => (filter.machineId ? rows.filter((r) => r.machineId === filter.machineId) : rows), [rows, filter.machineId]);
    const counts = useMemo(() => Object.fromEntries(STATUS_FILTERS.map((f) => [f.id, onMachine.filter((r) => f.has(r, unread.has(r.key))).length])), [onMachine, unread]);
    // The day turning over moves rows between groups; nothing else about the time does.
    const today = new Date().toDateString();
    const items = useMemo(() => {
        const f = STATUS_FILTERS.find((x) => x.id === filter.status) ?? STATUS_FILTERS[0]!;
        const list = homeOrder(onMachine.filter((r) => f.has(r, unread.has(r.key))));
        const out: Item[] = [];
        // What waits on you leads; the rest by the day it last moved, then what's snoozed and what's settled.
        for (const g of homeGroups(list, Date.now())) {
            out.push({ head: true, key: `head:${g.label}`, label: g.label, count: g.rows.length, needs: g.needs });
            out.push(...g.rows);
        }
        return out;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [onMachine, unread, filter.status, today]);
    const machine = filter.machineId ? ms.find((m) => m.machine.id === filter.machineId) : undefined;
    const chips = STATUS_FILTERS.filter((f) => f.id === "all" || f.id === filter.status || counts[f.id]);
    const connecting = ms.length > 0 && !rows.length && ms.some((m) => m.machine.status.get().phase !== "open");
    const renderItem = useCallback(
        ({ item, index }: { item: Item; index: number }) => ("head" in item ? <Heading head={item} first={index === 0} /> : <SessionRow row={item} unread={unread.has(item.key)} first={index === 0 || "head" in (items[index - 1] as Item)} />),
        [unread, items],
    );
    const filtered = filter.status !== "all" || !!filter.machineId;
    const MachineIcon = machine?.kind === "server" ? Server : Laptop;
    return (
        <>
            <View style={{ borderBottomWidth: GLASS ? 0 : hairline, borderBottomColor: p.line }}>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 8, paddingTop: 6, paddingBottom: 10, alignItems: "center" }}>
                    <Chip
                        label={machine ? machine.machine.name : "All machines"}
                        a11y={machine ? `${machine.machine.name}, choose a machine` : "All machines, choose a machine"}
                        on={!!machine}
                        strong
                        icon={machine ? <MachineIcon size={15} color={p.accentText} strokeWidth={2} /> : undefined}
                        after={<ChevronDown size={15} color={machine ? p.accentText : p.fg3} strokeWidth={2} style={{ marginLeft: -2 }} />}
                        onPress={() => router.push("/machines")}
                    />
                    <View style={{ width: hairline, height: 20, marginHorizontal: 2, backgroundColor: p.lineStrong }} />
                    {chips.map((f) => (
                        <Chip key={f.id} label={f.id === "all" ? "All" : f.label} count={f.id === "all" ? undefined : counts[f.id]} warn={f.id === "waiting"} on={filter.status === f.id} onPress={() => listFilter.set((x) => ({ ...x, status: f.id }))} />
                    ))}
                </ScrollView>
            </View>
            <FlatList
                style={{ flex: 1 }}
                data={items}
                keyExtractor={(r) => r.key}
                contentContainerStyle={{ paddingBottom: 8 + floor, flexGrow: 1 }}
                renderItem={renderItem}
                ListEmptyComponent={
                    <View style={{ alignItems: "center", gap: 6, paddingTop: 72, paddingHorizontal: 44 }}>
                        {connecting ? <Loading color={p.fg3} /> : <Search size={22} color={p.fg3} strokeWidth={2} />}
                        <T weight="600" style={{ fontSize: 17, lineHeight: 22, marginTop: 8, textAlign: "center" }}>
                            {connecting ? "Connecting…" : rows.length ? "None right now" : "No sessions yet"}
                        </T>
                        {filtered && !connecting ? (
                            <Button label="Clear filters" onPress={() => listFilter.set({ status: "all" })} style={{ marginTop: 14 }} />
                        ) : null}
                    </View>
                }
                ListFooterComponent={
                    <>
                        <Tap feedback="dim" accessibilityRole="button" accessibilityLabel="Archived sessions" onPress={() => router.push("/archived")} style={{ height: 52, marginTop: 20, marginHorizontal: 16, paddingLeft: 14, paddingRight: 12, borderRadius: 14, backgroundColor: p.fill1, flexDirection: "row", alignItems: "center", gap: 12 }}>
                            <Archive size={18} color={p.fg2} strokeWidth={2} />
                            <T weight="500" style={{ flex: 1, fontSize: 15.5, lineHeight: 20 }}>
                                Archived
                            </T>
                            <ChevronRight size={18} color={p.fg4} strokeWidth={2} />
                        </Tap>
                        {items.length ? (
                            <T v="meta" tone="fg3" style={{ textAlign: "center", marginTop: 18, marginBottom: 22, marginHorizontal: 36 }}>
                                Swipe a session left to rename or archive it.
                            </T>
                        ) : null}
                    </>
                }
            />
        </>
    );
});

/** A group's name over its rows, and how many there are. What needs you is in the colour that says so. */
function Heading({ head, first }: { head: Head; first: boolean }) {
    const p = usePalette();
    return (
        <View accessibilityRole="header" accessibilityLabel={`${head.label}, ${head.count}`} style={{ flexDirection: "row", gap: 6, paddingTop: first ? 14 : 20, paddingBottom: 6, paddingHorizontal: 18 }}>
            <T v="label" style={{ color: head.needs ? p.warn : p.fg3 }}>
                {head.label}
            </T>
            <T v="label" weight="500" style={{ color: head.needs ? p.warn : p.fg3, fontVariant: ["tabular-nums"] }}>
                {head.count}
            </T>
        </View>
    );
}

/** A filter. The one in use takes the accent's soft tone. */
export function Chip({ label, count, on, warn, strong, icon, after, a11y, onPress }: { label: string; count?: number; on: boolean; warn?: boolean; strong?: boolean; icon?: React.ReactNode; after?: React.ReactNode; a11y?: string; onPress: () => void }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            accessibilityState={{ selected: on }}
            accessibilityLabel={a11y ?? (count !== undefined ? `${label}, ${count}` : label)}
            onPress={onPress}
            style={{ height: 36, paddingHorizontal: 13, borderRadius: 18, flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: on ? p.accentSoft : undefined, borderWidth: GLASS ? 0 : hairline, borderColor: on ? "transparent" : p.lineStrong }}
        >
            {GLASS && !on ? <GlassFill radius={18} interactive /> : null}
            {icon}
            <T weight={on ? "600" : "500"} numberOfLines={1} style={{ fontSize: 14.5, lineHeight: 19, color: on ? p.accentText : strong ? p.fg : p.fg2 }}>
                {label}
            </T>
            {count !== undefined ? (
                <T weight={warn && !on ? "600" : "500"} style={{ fontSize: 14.5, lineHeight: 19, fontVariant: ["tabular-nums"], color: on ? p.accentText : warn ? p.warn : p.fg3 }}>
                    {count}
                </T>
            ) : null}
            {after}
        </Tap>
    );
}
