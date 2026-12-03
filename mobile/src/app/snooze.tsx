// Snooze, from a session's menu: the desktop's times (gui/src/lib/snooze.ts), each with when it is, then Custom…, a
// day and a time picked by touch. The machine is sent the moment; it wakes the session then, or when it needs you.

import { useEffect, useMemo, useState } from "react";
import { ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { clock, wakeTime } from "../../../gui/src/lib/format";
import { customProblem, nextMorning, snoozeChoices } from "../../../gui/src/lib/snooze";
import { openSession, rowByKey } from "../state/app";
import { snoozeSession } from "../control/actions";
import { CUSTOM_MINUTES, customAt, customDays, pickedOf } from "../sessions/snooze-times";
import { Chip } from "../home/Home";
import { Button } from "../ui/Button";
import { Choice } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { Segmented } from "../ui/Segmented";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";
import { ChevronRight } from "../ui/icons";

const WEEKDAY = new Intl.DateTimeFormat(undefined, { weekday: "short" });
const HOURS = Array.from({ length: 24 }, (_, h) => h);
const hourLabel = (h: number) => clock(new Date(2000, 0, 1, h).getTime()).replace(/:00/, "");

export default function SnoozeSheet() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const s = openSession(sessionKey);
    const before = rowByKey(sessionKey)?.snoozedUntil;
    // The times as of its opening, as the desktop's menu has them.
    const [now] = useState(Date.now);
    const choices = useMemo(() => snoozeChoices(now), [now]);
    const days = useMemo(() => customDays(now, (at) => WEEKDAY.format(at)), [now]);
    const [custom, setCustom] = useState(false);
    const [picked, setPicked] = useState(() => pickedOf(nextMorning(now), now));
    const [problem, setProblem] = useState<string>();
    useEffect(() => markShown("snooze sheet"), []);
    if (!s) return null;
    const at = customAt(days[picked.day]!.start, picked.hour, picked.minute);
    const go = (when: number) => {
        void Haptics.selectionAsync().catch(() => undefined);
        router.back();
        void snoozeSession(s.machine, s.id, when, before);
    };
    const pick = (next: Partial<typeof picked>) => {
        setPicked((was) => ({ ...was, ...next }));
        setProblem(undefined);
    };
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title={custom ? "Snooze until when?" : "Snooze"} />
            {!custom ? (
                <>
                    {choices.map((c) => (
                        <Choice
                            key={c.label}
                            label={c.label}
                            right={
                                <T v="small" tone="fg3">
                                    {c.hint}
                                </T>
                            }
                            onPress={() => go(c.at)}
                        />
                    ))}
                    <Choice label="Custom…" right={<ChevronRight size={18} color={p.fg4} strokeWidth={2} />} onPress={() => setCustom(true)} />
                </>
            ) : (
                <View style={{ gap: 14 }}>
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={{ paddingHorizontal: 16, gap: 8 }}>
                        {days.map((d, i) => (
                            <Chip key={d.start} label={d.label} on={picked.day === i} onPress={() => pick({ day: i })} />
                        ))}
                    </ScrollView>
                    <ScrollView horizontal showsHorizontalScrollIndicator={false} contentOffset={{ x: Math.max(0, picked.hour - 2) * 64, y: 0 }} contentContainerStyle={{ paddingHorizontal: 16, gap: 8 }}>
                        {HOURS.map((h) => (
                            <Chip key={h} label={hourLabel(h)} on={picked.hour === h} onPress={() => pick({ hour: h })} />
                        ))}
                    </ScrollView>
                    <View style={{ paddingHorizontal: 16 }}>
                        <Segmented label="Minutes" value={String(picked.minute)} options={CUSTOM_MINUTES.map((m) => ({ value: String(m), label: `:${String(m).padStart(2, "0")}` }))} onChange={(v) => pick({ minute: Number(v) })} />
                    </View>
                    <T v="small" tone={problem ? "danger" : "fg2"} style={{ paddingHorizontal: 20 }}>
                        {problem ?? `Wakes ${wakeTime(at, Date.now(), true)}`}
                    </T>
                    <View style={{ flexDirection: "row", gap: 8, paddingHorizontal: 16 }}>
                        <Button label="Back" onPress={() => setCustom(false)} style={{ flex: 1 }} />
                        <Button
                            kind="ink"
                            label="Snooze"
                            onPress={() => {
                                const wrong = customProblem(at, Date.now());
                                if (wrong) return setProblem(wrong);
                                go(at);
                            }}
                            style={{ flex: 1 }}
                        />
                    </View>
                </View>
            )}
        </View>
    );
}
