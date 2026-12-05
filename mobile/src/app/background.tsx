// A session's background commands, from its menu, as the desktop's Commands
// tab lists them (gui/src/components/RightPanel.tsx): the shells and monitors
// that run, with Stop; those that finished; then the pull requests the agent
// watches, each of which it can stop watching.

import { useEffect, useState } from "react";
import { Linking, View } from "react-native";
import { Loading } from "../ui/Loading";
import { useLocalSearchParams } from "expo-router";
import type { WatchInfo } from "@shared/protocol";
import { openSession, say, type OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { markShown } from "../ui/perf";
import { SheetScroll } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { GitPullRequestArrow, X } from "../ui/icons";
import { Heading, Line, useTicks, WorkList } from "../work/Rows";
import { running, useProviders, useWork } from "../work/state";

export default function BackgroundSheet() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const s = openSession(decodeURIComponent(raw ?? ""));
    useEffect(() => markShown("background sheet"), []);
    if (!s)
        return (
            <SheetScroll title="Background tasks">
                <Line text="This session's machine isn't connected" />
            </SheetScroll>
        );
    return <Background s={s} />;
}

function Background({ s }: { s: OpenSession }) {
    const p = usePalette();
    const work = useWork(s);
    useTicks(running(work.commands) > 0);
    const state = useStore(s.store, (x) => x.view?.state);
    const agents = useStore(s.store, (x) => x.view?.agents);
    const online = usePhase(s.machine) === "open";
    const providers = useProviders(s.machine, online);
    return (
        <SheetScroll title="Background tasks">
            {online ? null : <Line text={`${s.machine.name} isn't connected`} tone="warn" />}
            {!state || !agents ? (
                <Loading color={p.fg3} style={{ padding: 30 }} />
            ) : work.commands.length || work.watches.length ? (
                <>
                    {work.commands.length ? <WorkList s={s} tab="commands" rows={work.commands} state={state} agents={agents} providers={providers} online={online} /> : null}
                    {work.watches.length ? (
                        <>
                            <Heading label="Watching" />
                            {work.watches.map((w) => (
                                <Watch key={w.id} s={s} w={w} online={online} />
                            ))}
                        </>
                    ) : null}
                </>
            ) : (
                <Line text="No commands running" />
            )}
            <View style={{ height: 8 }} />
        </SheetScroll>
    );
}

/** A pull request the agent watches: it's woken when checks fail or someone comments. It opens the pull request. */
function Watch({ s, w, online }: { s: OpenSession; w: WatchInfo; online: boolean }) {
    const p = usePalette();
    const [busy, setBusy] = useState(false);
    const tone = /failing|conflicts|can't reach/.test(w.detail ?? "") ? "danger" : /passed/.test(w.detail ?? "") ? "ok" : "fg3";
    const label = w.label.replace(/ in \S+$/, "");
    const body = (
        <>
            <View style={{ width: 24, alignItems: "center" }}>
                <GitPullRequestArrow size={20} color={p.fg2} strokeWidth={2} />
            </View>
            <View style={{ flex: 1, gap: 2 }}>
                <T v="row" numberOfLines={1}>
                    {label}
                </T>
                <T v="meta" tone="fg3" numberOfLines={1}>
                    Wakes the agent on news
                </T>
            </View>
            {w.detail ? (
                <T v="meta" tone={tone} numberOfLines={1} style={{ maxWidth: 130 }}>
                    {w.detail}
                </T>
            ) : null}
            <Tap
                accessibilityRole="button"
                accessibilityLabel={`Stop watching ${w.label}`}
                disabled={busy || !online}
                onPress={() => {
                    setBusy(true);
                    void s.machine
                        .call("session.stopWatch", { id: s.id, watchId: w.id })
                        .catch((e: Error) => say(e.message || "Couldn't stop watching", "error"))
                        .finally(() => setBusy(false));
                }}
                style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: online ? 1 : 0.4 }}
            >
                {busy ? <Loading size="small" color={p.fg3} /> : <X size={19} color={p.fg3} strokeWidth={2} />}
            </Tap>
        </>
    );
    const style = { flexDirection: "row" as const, alignItems: "center" as const, gap: 14, minHeight: 60, paddingVertical: 8, paddingLeft: 20, paddingRight: 8 };
    return w.url ? (
        <Tap accessibilityRole="link" accessibilityLabel={`Open ${label}`} feedback="fill" onPress={() => void Linking.openURL(w.url!)} style={style}>
            {body}
        </Tap>
    ) : (
        <View style={style}>{body}</View>
    );
}
