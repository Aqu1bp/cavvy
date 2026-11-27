// The session's schedules, as the desktop lists them over its message box
// (gui/src/components/ScheduleTab.tsx): what runs when, with pause or resume,
// run now and delete; the resume after a usage limit, when it picks up again.
// New loop starts one, as /loop does.

import { memo, useEffect, useState } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import type { ScheduleInfo } from "@shared/protocol";
import { listedSchedules } from "../../../gui/src/lib/notices";
import { until } from "../../../gui/src/lib/limits";
import { openSession, say, type LiveSession, type OpenSession } from "../state/app";
import type { MachineStatus } from "../state/machine";
import { shallowArray, Store, useStore } from "../state/store";
import { Choice } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { SheetScroll } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { useNow } from "../ui/useNow";
import { CalendarClock, FastForward, Hourglass, Pause, Play, Plus, Repeat, X } from "../ui/icons";

const NONE = new Store<LiveSession>({ loading: true });
const NONE_STATUS = new Store<MachineStatus>({ phase: "off", attempt: 0 });
const EMPTY: ScheduleInfo[] = [];

/** "10:08 AM" today, "Thu 10:08 AM" on another day. */
function timeText(ms: number, at: number): string {
    const d = new Date(ms);
    const time = d.toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    return d.toDateString() === new Date(at).toDateString() ? time : `${d.toLocaleDateString(undefined, { weekday: "short" })} ${time}`;
}

function nextText(s: ScheduleInfo, at: number): string {
    if (s.paused) return "Paused";
    if (s.due) return "Runs when this turn ends";
    if (s.nextAt === undefined) return "";
    return s.nextAt - at < 60_000 ? `Next ${timeText(s.nextAt, at)}` : `Next ${timeText(s.nextAt, at)} · in ${until(s.nextAt, at)}`;
}

/** The resume after a usage limit, in a few words: when it picks up again (its prompt is for the agent, not the user). */
function resumeText(s: ScheduleInfo, at: number): string {
    if (s.due || s.nextAt === undefined) return "Continues when this turn ends";
    return `Continues after the limit resets · ${timeText(s.nextAt, at)}${s.nextAt - at >= 60_000 ? `, in ${until(s.nextAt, at)}` : ""}`;
}

export default function Schedules() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const p = usePalette();
    const s = openSession(sessionKey);
    // Not the resume where the conversation's limit card already says it (lib/notices.ts listedSchedules).
    const items = useStore(s?.store ?? NONE, (x) => (x.view ? listedSchedules(x.view.state.schedules ?? EMPTY, x.view.turns[x.view.turns.length - 1]?.blocks) : EMPTY), shallowArray);
    const now = useNow(30_000);
    const connected = useStore(s?.machine.status ?? NONE_STATUS, (st) => st.phase === "open");
    useEffect(() => markShown("schedules sheet"), []);
    return (
        <SheetScroll title="Schedules">
            {s && !connected ? (
                <T v="small" tone="warn" style={{ paddingHorizontal: 20, paddingBottom: 8 }}>
                    {s.machine.status.get().problem?.message ?? `${s.machine.name} isn't connected.`}
                </T>
            ) : null}
            {s && items.length ? (
                items.map((it) => <ScheduleRow key={it.id} s={s} item={it} now={now} />)
            ) : (
                <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingTop: 4, paddingBottom: 10 }}>
                    No schedules
                </T>
            )}
            {s ? (
                <Choice
                    label="New loop"
                    icon={<Plus size={20} color={p.fg2} strokeWidth={1.8} />}
                    onPress={() => {
                        router.back();
                        router.push({ pathname: "/loop", params: { key: sessionKey } });
                    }}
                />
            ) : null}
        </SheetScroll>
    );
}

function IconButton({ label, disabled, onPress, children }: { label: string; disabled?: boolean; onPress: () => void; children: React.ReactNode }) {
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={label}
            disabled={disabled}
            onPress={onPress}
            style={{ width: 42, height: 44, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.4 : 1 }}
        >
            {children}
        </Tap>
    );
}

const ScheduleRow = memo(function ScheduleRow({ s, item, now }: { s: OpenSession; item: ScheduleInfo; now: number }) {
    const p = usePalette();
    const [busy, setBusy] = useState(false);
    const act = async (action: "pause" | "resume" | "run" | "delete") => {
        setBusy(true);
        try {
            const r = await s.machine.call("session.schedule", { id: s.id, scheduleId: item.id, action });
            if (!r.found) say("That schedule has already finished");
        } catch (e) {
            say((e as Error).message || "Couldn't change the schedule", "error");
        } finally {
            setBusy(false);
        }
    };
    const resume = item.kind === "resume";
    const Icon = item.kind === "loop" ? Repeat : resume ? Hourglass : CalendarClock;
    const meta = resume ? "" : [item.when, nextText(item, now)].filter(Boolean).join(" · ");
    return (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 60, paddingVertical: 8, paddingLeft: 20, paddingRight: 6 }}>
            <Icon size={19} color={item.paused ? p.fg4 : p.fg2} strokeWidth={1.9} />
            <View style={{ flex: 1, gap: 2 }}>
                <T v="row" tone={item.paused ? "fg3" : "fg"} numberOfLines={2}>
                    {resume ? resumeText(item, now) : item.prompt}
                </T>
                {meta ? (
                    <T v="meta" tone={item.due ? "warn" : "fg3"} numberOfLines={1}>
                        {meta}
                    </T>
                ) : null}
            </View>
            {/* Not the resume: before the reset it would only hit the limit again. */}
            {!resume ? (
                <>
                    <IconButton label={item.paused ? "Resume schedule" : "Pause schedule"} disabled={busy} onPress={() => void act(item.paused ? "resume" : "pause")}>
                        {item.paused ? <Play size={18} color={p.fg} strokeWidth={2} /> : <Pause size={18} color={p.fg} strokeWidth={2} />}
                    </IconButton>
                    <IconButton label="Run schedule now" disabled={busy || item.due} onPress={() => void act("run")}>
                        <FastForward size={18} color={p.fg} strokeWidth={2} />
                    </IconButton>
                </>
            ) : null}
            <IconButton label={resume ? "Don't continue" : "Delete schedule"} disabled={busy} onPress={() => void act("delete")}>
                <X size={19} color={p.fg} strokeWidth={2.1} />
            </IconButton>
        </View>
    );
});
