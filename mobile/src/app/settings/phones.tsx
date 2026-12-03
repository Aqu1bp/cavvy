// The phones paired with a Mac, as its desktop Settings → Phone lists them:
// each with when it was last seen, and Remove (it's signed out at once and its
// key taken off the servers). Add phone shows a code for another to scan.

import { useEffect } from "react";
import { Alert, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import type { PhoneInfo } from "@shared/protocol";
import { ago } from "../../../../gui/src/lib/format";
import { say } from "../../state/app";
import { configs } from "../../state/registry";
import { useStore } from "../../state/store";
import { errorText, useAsk, useAway, useMachine } from "../../settings/data";
import { Group, Note, Page, Quiet, Row, Verb } from "../../settings/kit";
import { markShown } from "../../ui/perf";
import { usePalette } from "../../ui/theme";
import { Smartphone } from "../../ui/icons";

function seen(p: PhoneInfo): string {
    if (p.connected) return "Connected";
    if (!p.lastSeen) return "Not connected yet";
    const a = ago(p.lastSeen);
    return a === "now" ? "Seen just now" : /^\d+[mhd]$/.test(a) ? `Seen ${a} ago` : `Seen ${a}`;
}

export default function Phones() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const p = usePalette();
    const m = useMachine(id);
    const away = useAway(m);
    const { data, error, loading, reload } = useAsk<PhoneInfo[]>(m, "phones", (x) => x.call("phones.list", {}).then((r) => r.phones));
    // This phone, as that Mac knows it.
    const me = useStore(configs, (all) => {
        const c = all.find((x) => x.id === id);
        return c?.kind === "mac" ? c.phone : undefined;
    });
    useEffect(() => markShown("phones"), []);
    if (!m)
        return (
            <Page title="Phones">
                <Note>Not connected</Note>
            </Page>
        );
    const remove = (ph: PhoneInfo) =>
        Alert.alert(`Remove ${ph.name}?`, "It loses access to your Mac and your servers.", [
            { text: "Cancel", style: "cancel" },
            {
                text: "Remove",
                style: "destructive",
                onPress: () =>
                    void m
                        .call("phones.remove", { id: ph.id })
                        .then(() => {
                            say(`Removed ${ph.name}`);
                            reload();
                        })
                        .catch((e) => say(errorText(e), "error")),
            },
        ]);
    // This phone first.
    const list = (data ?? []).slice().sort((a, b) => Number(b.id === me) - Number(a.id === me));
    return (
        <Page title="Phones" sub={m.name}>
            {away ? <Note>{away}</Note> : null}
            {loading ? <Quiet /> : null}
            {error && !data ? <Note tone="danger">{error}</Note> : null}
            {data || !away ? (
                <View pointerEvents={away ? "none" : "auto"} style={{ opacity: away ? 0.5 : 1 }}>
                    <Group>
                        {list.map((ph) => (
                            <Row
                                key={ph.id}
                                round icon={<Smartphone size={19} color={p.fg2} strokeWidth={2} />}
                                label={ph.name}
                                detail={ph.id === me ? "This phone" : seen(ph)}
                                onPress={ph.id === me ? undefined : () => remove(ph)}
                                right={ph.id === me ? undefined : <Verb label="Remove" tone="danger" />}
                            />
                        ))}
                        <Row label="Add phone" tone="accentText" onPress={() => router.push({ pathname: "/settings/pair", params: { id: m.id } })} chevron={false} />
                    </Group>
                </View>
            ) : null}
        </Page>
    );
}
