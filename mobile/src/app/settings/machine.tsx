// One machine, from its row in Settings: when it can't be reached, why and
// what fixes it; then what its desktop Settings has (General, Providers,
// Plugins, Usage; a Mac also its servers and the phones paired with it;
// About), each a page of its own; then its sessions alone in the list, and for
// a Mac, Forget.

import { useEffect } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { holdsServers, useHello, useMachine } from "../../settings/data";
import { Group, Note, Page, Row } from "../../settings/kit";
import { linkWord, useMachineStatus } from "../../home/data";
import { listFilter } from "../../sessions/filter";
import { configs } from "../../state/registry";
import type { Machine } from "../../state/machine";
import { useStore } from "../../state/store";
import { Button } from "../../ui/Button";
import { markShown } from "../../ui/perf";
import { usePalette } from "../../ui/theme";
import { Activity, Info, List, Puzzle, Server, SlidersHorizontal, Smartphone, Sparkles, Trash2 } from "../../ui/icons";
import { askForget } from "../machine";

export default function MachineSettings() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const m = useMachine(id);
    useEffect(() => markShown("machine settings"), []);
    if (!m)
        return (
            <Page title="Settings">
                <Note>This machine isn't on this phone any more.</Note>
            </Page>
        );
    return <Body m={m} />;
}

function Body({ m }: { m: Machine }) {
    const p = usePalette();
    const st = useMachineStatus(m);
    const hello = useHello(m);
    const mac = useStore(configs, (all) => all.find((c) => c.id === m.id && c.kind === "mac"));
    const go = (pathname: string) => router.push({ pathname: pathname as never, params: { id: m.id } });
    const icon = (I: typeof Info) => <I size={19} color={p.fg2} strokeWidth={1.8} />;
    // Something to fix (signed out, turned away), or tries that keep failing: say why, and offer the way back.
    const stuck = st.phase === "needs-you" || (st.phase === "retrying" && st.attempt > 1);
    return (
        <Page title={m.name} sub={linkWord(st)}>
            {stuck ? (
                <View style={{ paddingHorizontal: 20, paddingBottom: 24, gap: 14 }}>
                    <Note tone={st.phase === "needs-you" ? "danger" : "fg3"} style={{ paddingHorizontal: 0, paddingBottom: 0 }}>
                        {st.problem?.message ?? "Can't reach it."}
                    </Note>
                    <Button
                        kind="ink"
                        label={st.problem?.fix ?? "Try again"}
                        onPress={() => (st.problem?.code === "signed-out" || st.problem?.code === "unpaired" ? router.push("/pair") : m.retry())}
                    />
                </View>
            ) : null}
            <Group>
                <Row round icon={icon(SlidersHorizontal)} label="General" onPress={() => go("/settings/general")} />
                <Row round icon={icon(Sparkles)} label="Providers" onPress={() => go("/settings/providers")} />
                <Row round icon={icon(Puzzle)} label="Plugins" onPress={() => go("/settings/plugins")} />
                <Row round icon={icon(Activity)} label="Usage" onPress={() => go("/settings/usage")} />
            </Group>
            {holdsServers(m) ? (
                <Group>
                    <Row round icon={icon(Server)} label="Servers" onPress={() => go("/settings/servers")} />
                    <Row round icon={icon(Smartphone)} label="Phones" onPress={() => go("/settings/phones")} />
                </Group>
            ) : null}
            <Group>
                <Row round icon={icon(Info)} label="About" value={hello?.version} onPress={() => go("/settings/about")} />
            </Group>
            <Group>
                <Row
                    round
                    icon={icon(List)}
                    label="Show only its sessions"
                    chevron={false}
                    onPress={() => {
                        listFilter.set((f) => ({ ...f, machineId: m.id }));
                        router.dismissAll();
                    }}
                />
                {mac?.kind === "mac" ? <Row round icon={<Trash2 size={19} color={p.danger} strokeWidth={1.8} />} label="Forget" tone="danger" chevron={false} onPress={() => askForget(mac)} /> : null}
            </Group>
        </Page>
    );
}
