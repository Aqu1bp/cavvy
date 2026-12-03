// Which machine's sessions Home lists, from its first filter: all of them, or
// one. Each says how it stands and how many sessions it has.

import { useEffect, useMemo } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { plural } from "../../../gui/src/lib/format";
import { allRows, lists, machines } from "../state/app";
import type { Machine } from "../state/machine";
import { useStore } from "../state/store";
import { linkWord, useMachineStatus } from "../home/data";
import { phaseColor } from "../sessions/MachinesPill";
import { listFilter } from "../sessions/filter";
import { Choice, Tile } from "../ui/Choice";
import { Mark } from "../ui/Mark";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { usePalette } from "../ui/theme";
import { Laptop, Server } from "../ui/icons";

const ORDER = { mac: 0, dev: 1, server: 2 } as const;

export default function Machines() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const ms = useStore(machines);
    const all = useStore(lists);
    const chosen = useStore(listFilter, (f) => f.machineId);
    const rows = useMemo(() => allRows(all), [all, ms]);
    useEffect(() => markShown("machines"), []);
    const pick = (id?: string) => {
        listFilter.set((f) => ({ ...f, machineId: id }));
        router.back();
    };
    const ordered = [...ms].sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
    return (
        <View style={{ paddingBottom: insets.bottom + 14 }}>
            <SheetHeader title="Machines" />
            <Choice
                label="All machines"
                detail={plural(rows.length, "session")}
                on={!chosen}
                icon={
                    <Tile on={!chosen}>
                        <Mark size={16} color={p.fg2} />
                    </Tile>
                }
                onPress={() => pick(undefined)}
            />
            {ordered.map((e) => (
                <MachineChoice key={e.machine.id} m={e.machine} count={rows.filter((r) => r.machineId === e.machine.id).length} on={chosen === e.machine.id} onPress={() => pick(e.machine.id)} />
            ))}
        </View>
    );
}

function MachineChoice({ m, count, on, onPress }: { m: Machine; count: number; on: boolean; onPress: () => void }) {
    const p = usePalette();
    const st = useMachineStatus(m);
    const Icon = m.kind === "server" ? Server : Laptop;
    return (
        <Choice
            label={m.name}
            detail={`${linkWord(st)} · ${plural(count, "session")}`}
            on={on}
            icon={
                <Tile on={on}>
                    <Icon size={18} color={st.phase === "open" ? p.fg2 : p.fg3} strokeWidth={2} />
                    <View style={{ position: "absolute", right: -2, bottom: -2, width: 11, height: 11, borderRadius: 5.5, backgroundColor: phaseColor(p, st.phase), borderWidth: 2, borderColor: on ? p.accentSoft : p.sheet }} />
                </Tile>
            }
            onPress={onPress}
        />
    );
}
