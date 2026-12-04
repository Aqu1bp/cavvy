// The session's /goal: what it's working toward, where it stands (the
// desktop's words, gui/src/components/GoalTab.tsx), why it's paused or waiting
// and what the last check said, and the desktop's buttons: pause or resume,
// and clear. They're the /goal command, as on the desktop.

import { useEffect, useState } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openSession, say, type LiveSession } from "../state/app";
import type { MachineStatus } from "../state/machine";
import { Store, useStore } from "../state/store";
import { goalPausable, goalStatus } from "../goal/GoalLine";
import { Button } from "../ui/Button";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";
import { useNow } from "../ui/useNow";
import { Pause, Play, X } from "../ui/icons";

const NONE = new Store<LiveSession>({ loading: true });
const NONE_STATUS = new Store<MachineStatus>({ phase: "off", attempt: 0 });

export default function GoalSheet() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const s = openSession(sessionKey);
    const goal = useStore(s?.store ?? NONE, (x) => x.view?.state.goal);
    const connected = useStore(s?.machine.status ?? NONE_STATUS, (st) => st.phase === "open");
    // Its clock, while it runs and this is open.
    const now = useNow(goal && goal.state !== "paused" ? 1000 : 60_000);
    const [busy, setBusy] = useState<"pause" | "resume" | "clear">();
    useEffect(() => markShown("goal sheet"), []);
    // Cleared (here, on the desktop, or reached): nothing left to show.
    useEffect(() => {
        if (!goal) router.back();
    }, [!goal]);
    if (!s || !goal) return null;
    const run = async (what: "pause" | "resume" | "clear") => {
        if (busy) return;
        setBusy(what);
        try {
            await s.machine.call("session.send", { id: s.id, text: `/goal ${what}` });
        } catch (e) {
            say((e as Error).message || "Couldn't change the goal", "error");
        } finally {
            setBusy(undefined);
        }
    };
    const paused = goal.state === "paused";
    const tone = goal.state === "waiting" ? "warn" : paused ? "fg3" : "working";
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title="Goal" />
            <View style={{ paddingHorizontal: 20, gap: 10 }}>
                {goal.judge === "native" && goal.by ? (
                    <T v="meta" tone="fg3">
                        {goal.by}
                    </T>
                ) : null}
                <T v="body" selectable>
                    {goal.condition}
                </T>
                <T v="sub" tone={tone}>
                    {goalStatus(goal, now)}
                </T>
                {goal.note ? (
                    <T v="small" tone="fg2">
                        {goal.note}
                    </T>
                ) : null}
                {goal.lastReason ? (
                    <T v="small" tone="fg3" selectable>
                        Last check: {goal.lastReason}
                    </T>
                ) : null}
                {!connected ? (
                    <T v="small" tone="warn">
                        {s.machine.status.get().problem?.message ?? `${s.machine.name} isn't connected.`}
                    </T>
                ) : null}
                <View style={{ flexDirection: "row", gap: 8, paddingTop: 8 }}>
                    {goalPausable(goal) ? (
                        <Button
                            label={paused ? "Resume" : "Pause"}
                            icon={paused ? <Play size={16} color={p.fg} strokeWidth={2} /> : <Pause size={16} color={p.fg} strokeWidth={2} />}
                            busy={busy === "pause" || busy === "resume"}
                            disabled={!!busy || !connected}
                            onPress={() => void run(paused ? "resume" : "pause")}
                            style={{ flex: 1 }}
                        />
                    ) : null}
                    <Button
                        kind="danger"
                        label="Clear"
                        icon={<X size={16} color={p.danger} strokeWidth={2.2} />}
                        busy={busy === "clear"}
                        disabled={!!busy || !connected}
                        onPress={() => void run("clear")}
                        style={{ flex: 1 }}
                    />
                </View>
            </View>
        </View>
    );
}
