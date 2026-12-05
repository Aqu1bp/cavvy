// A session's sub-agents, from its menu, as the desktop's Agents tab lists
// them (gui/src/components/RightPanel.tsx): each once, what runs first with
// Stop, then what finished. A row opens the agent's own view.

import { useEffect } from "react";
import { View } from "react-native";
import { Loading } from "../ui/Loading";
import { useLocalSearchParams } from "expo-router";
import { openSession, type OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { markShown } from "../ui/perf";
import { SheetScroll } from "../ui/Sheet";
import { usePalette } from "../ui/theme";
import { Line, useTicks, WorkList } from "../work/Rows";
import { running, useProviders, useWork } from "../work/state";

export default function AgentsSheet() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const s = openSession(decodeURIComponent(raw ?? ""));
    useEffect(() => markShown("agents sheet"), []);
    if (!s)
        return (
            <SheetScroll title="Agents">
                <Line text="This session's machine isn't connected" />
            </SheetScroll>
        );
    return <Agents s={s} />;
}

function Agents({ s }: { s: OpenSession }) {
    const p = usePalette();
    const work = useWork(s);
    useTicks(running(work.agents) > 0);
    const state = useStore(s.store, (x) => x.view?.state);
    const agents = useStore(s.store, (x) => x.view?.agents);
    const more = useStore(s.store, (x) => x.view?.agentsMore);
    const online = usePhase(s.machine) === "open";
    const providers = useProviders(s.machine, online);
    return (
        <SheetScroll title="Agents">
            {online ? null : <Line text={`${s.machine.name} isn't connected`} tone="warn" />}
            {!state || !agents ? (
                <Loading color={p.fg3} style={{ padding: 30 }} />
            ) : work.agents.length || more ? (
                <WorkList s={s} tab="agents" rows={work.agents} state={state} agents={agents} providers={providers} online={online} />
            ) : (
                <Line text="No agents yet" />
            )}
            <View style={{ height: 8 }} />
        </SheetScroll>
    );
}
