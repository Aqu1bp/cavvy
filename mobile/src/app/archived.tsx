// Archived sessions, from the end of Home's list: each machine's, newest first.
// One opens as any session does; Restore puts it back in the list.

import { useEffect, useState } from "react";
import { FlatList, View } from "react-native";
import { Loading } from "../ui/Loading";
import { router } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { ago } from "../../../gui/src/lib/format";
import { keyOf, machines, say, type Row } from "../state/app";
import { useStore } from "../state/store";
import { goToSession } from "../sessions/SessionRow";
import { Button } from "../ui/Button";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { useNow } from "../ui/useNow";
import { radius, usePalette } from "../ui/theme";

export default function Archived() {
    const insets = useSafeAreaInsets();
    const p = usePalette();
    const ms = useStore(machines);
    const now = useNow(60_000);
    const [rows, setRows] = useState<Row[] | undefined>();
    const [failed, setFailed] = useState<string>();
    useEffect(() => markShown("archived"), []);
    useEffect(() => {
        const open = ms.filter((e) => e.machine.open);
        if (!open.length) return setRows([]);
        void Promise.allSettled(open.map((e) => e.machine.call("sessions.list", { archived: true, limit: 100 }).then((list) => list.map((s) => ({ ...s, key: keyOf(e.machine.id, s.id), machineId: e.machine.id })))))
            .then((all) => {
                const got = all.flatMap((r) => (r.status === "fulfilled" ? r.value : []));
                if (!got.length && all.some((r) => r.status === "rejected")) setFailed("Couldn't load archived sessions");
                setRows(got.sort((a, b) => b.updatedAt - a.updatedAt));
            });
    }, [ms]);
    const restore = (r: Row) => {
        const m = ms.find((e) => e.machine.id === r.machineId)?.machine;
        if (!m) return;
        setRows((now) => now?.filter((x) => x.key !== r.key));
        void m
            .call("session.archive", { id: r.id, archived: false })
            .then(() => say("Restored"))
            .catch((e: Error) => {
                setRows((now) => (now ? [r, ...now].sort((a, b) => b.updatedAt - a.updatedAt) : now));
                say(e.message || "Couldn't restore", "error");
            });
    };
    const many = ms.length > 1;
    return (
        <FlatList
                    data={rows ?? []}
                    keyExtractor={(r) => r.key}
                    stickyHeaderIndices={[0]}
                    ListHeaderComponent={
                        <View style={{ backgroundColor: p.sheet }}>
                            <SheetHeader title="Archived" />
                        </View>
                    }
                    ListEmptyComponent={
                        !rows ? (
                            <Loading style={{ padding: 30 }} />
                        ) : (
                            <T v="small" tone="fg3" style={{ paddingHorizontal: 44, paddingTop: 28, paddingBottom: 36, textAlign: "center" }}>
                                {failed ?? (ms.some((e) => e.machine.open) ? "Nothing archived" : "No machine connected")}
                            </T>
                        )
                    }
                    contentContainerStyle={{ paddingBottom: insets.bottom + 14 }}
                    renderItem={({ item: r }) => (
                        <View style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 8, paddingRight: 8 }}>
                            <Tap
                                feedback="fill"
                                accessibilityRole="button"
                                accessibilityLabel={r.title || "Untitled"}
                                onPress={() => {
                                    router.back();
                                    goToSession(r.key);
                                }}
                                style={{ flex: 1, minHeight: 56, justifyContent: "center", paddingLeft: 12, paddingRight: 10, paddingVertical: 8, gap: 1, borderRadius: radius.row }}
                            >
                                <T v="row" weight="500" numberOfLines={1}>
                                    {r.title || "Untitled"}
                                </T>
                                <T v="sub" tone="fg3" numberOfLines={1}>
                                    {ago(r.updatedAt, now)} · {r.projectName}
                                    {many ? ` · ${ms.find((e) => e.machine.id === r.machineId)?.machine.name ?? ""}` : ""}
                                </T>
                            </Tap>
                            <Button size="sm" label="Restore" onPress={() => restore(r)} />
                        </View>
                    )}
                />
    );
}
