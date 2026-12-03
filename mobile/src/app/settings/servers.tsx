// The servers a Mac's Cavvy runs on, asked of that Mac (servers.list), as the
// desktop's list of machines has them: each opens what's done with it (Update
// when it's behind, Stop, Remove); Add server adds one, and puts this phone's
// key there too. Without the Mac connected there's nothing to ask.

import { useEffect } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import type { ServerSummary } from "@shared/protocol";
import { configs } from "../../state/registry";
import { shallowArray, useStore } from "../../state/store";
import { useAsk, useAway, useMachine } from "../../settings/data";
import { Group, Note, Page, Quiet, Row, Verb } from "../../settings/kit";
import { updatingServers } from "../../settings/servers";
import { markShown } from "../../ui/perf";
import { usePalette } from "../../ui/theme";
import { Server } from "../../ui/icons";

export default function Servers() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const p = usePalette();
    const m = useMachine(id);
    const away = useAway(m);
    const { data, error, loading, reload } = useAsk<ServerSummary[]>(m, "servers", (x) => x.call("servers.list", {}).then((r) => r.servers));
    const updating = useStore(updatingServers);
    // How this phone reaches each one itself (its key put there by the Mac, or why not).
    const reach = useStore(configs, (all) => all.filter((c) => c.kind === "server" && c.mac === id), shallowArray);
    useEffect(() => markShown("servers"), []);
    // Back from adding or removing one: the list as it is now.
    useEffect(() => (m ? m.on((ev) => (ev.type === "servers.changed" || ev.type === "phone.servers") && reload()) : undefined), [m, reload]);
    if (!m)
        return (
            <Page title="Servers">
                <Note>Connect to your Mac to add servers</Note>
            </Page>
        );
    return (
        <Page title="Servers" sub={m.name}>
            {away ? <Note>Connect to your Mac to add servers</Note> : null}
            {loading ? <Quiet /> : null}
            {error && !data ? <Note tone="danger">{error}</Note> : null}
            {data || !away ? (
                <View pointerEvents={away ? "none" : "auto"} style={{ opacity: away ? 0.5 : 1 }}>
                    {data && !data.length ? <Note>No servers yet</Note> : null}
                    <Group>
                        {(data ?? []).map((s) => {
                            const r = reach.find((c) => c.name === s.name);
                            const phone =
                                r?.kind === "server" && r.state !== "ready"
                                    ? (r.problem ?? (r.state === "adding" ? "Being set up for this phone…" : r.state === "unsupported" ? "Only through your Mac" : "Not set up for this phone"))
                                    : undefined;
                            return (
                                <Row
                                    key={s.name}
                                    round icon={<Server size={19} color={p.fg2} strokeWidth={2} />}
                                    label={s.name}
                                    detail={[s.destination, s.cost, phone].filter(Boolean).join(" · ")}
                                    detailTone={r?.kind === "server" && r.state === "failed" ? "warn" : "fg3"}
                                    right={updating.includes(s.name) ? undefined : s.behind ? <Verb label="Update" /> : undefined}
                                    busy={updating.includes(s.name)}
                                    chevron
                                    onPress={() => router.push({ pathname: "/settings/server", params: { id: m.id, name: s.name } })}
                                />
                            );
                        })}
                        <Row label="Add server" tone="accentText" onPress={() => router.push({ pathname: "/settings/server-add", params: { id: m.id } })} chevron={false} />
                    </Group>
                </View>
            ) : null}
        </Page>
    );
}
