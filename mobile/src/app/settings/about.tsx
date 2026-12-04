// A machine's Cavvy: its version, and its updates. A Mac updates itself from
// main, as its desktop Settings → About does (Check now, Update & restart,
// asked first while sessions there are working). A server is brought up to
// its Mac's version by that Mac, when the Mac says it's behind.

import { useEffect, useState } from "react";
import { Alert } from "react-native";
import { useLocalSearchParams } from "expo-router";
import type { AppUpdateInfo, ServerSummary } from "@shared/protocol";
import { updateView } from "../../../../gui/src/lib/app-update";
import { lists, say } from "../../state/app";
import type { Machine } from "../../state/machine";
import { useStore } from "../../state/store";
import { errorText, useAsk, useAway, useHello, useMachine, usePhaseOf } from "../../settings/data";
import { configs, type MacConfig } from "../../state/registry";
import { Group, Note, Page, Row } from "../../settings/kit";
import { updateServer, updatingServers } from "../../settings/servers";
import { markShown } from "../../ui/perf";
import { useNow } from "../../ui/useNow";

const PLATFORMS: Record<string, string> = { darwin: "macOS", win32: "Windows", linux: "Linux" };

export default function About() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const m = useMachine(id);
    const away = useAway(m);
    const hello = useHello(m);
    useEffect(() => markShown("about"), []);
    if (!m)
        return (
            <Page title="About">
                <Note>Not connected</Note>
            </Page>
        );
    return (
        <Page title="About" sub={m.name}>
            {away ? <Note>{away}</Note> : null}
            <Group>
                <Row label="Version" value={hello?.version ?? "—"} />
                <Row label="Platform" value={PLATFORMS[hello?.platform ?? ""] ?? hello?.platform ?? "—"} />
            </Group>
            {m.kind === "server" ? <ServerUpdate m={m} /> : <AppUpdate m={m} />}
        </Page>
    );
}

/** The Mac's own Cavvy, updating itself from main. */
function AppUpdate({ m }: { m: Machine }) {
    const now = useNow(30_000);
    const { data: u, error, set } = useAsk<AppUpdateInfo>(m, "update", (x) => x.call("app.update.get", {}));
    const [asking, setAsking] = useState(false);
    const [starting, setStarting] = useState(false);
    // Those working on this machine: the restart stops them.
    const working = useStore(lists, (all) => (all[m.id] ?? []).filter((s) => s.status === "running").length);
    useEffect(() => m.on((ev) => ev.type === "app.update" && set(ev.info)), [m, set]);
    if (!u) return error ? <Note tone="danger">{error}</Note> : null;
    const v = updateView(u, working, now);
    if (!v) return null;
    const check = async () => {
        setAsking(true);
        try {
            set(await m.call("app.update.check", {}, 120_000));
        } catch (e) {
            say(errorText(e), "error");
        } finally {
            setAsking(false);
        }
    };
    const start = async () => {
        setStarting(true);
        try {
            set(await m.call("app.update.start", {}));
        } catch (e) {
            say(errorText(e), "error");
        } finally {
            setStarting(false);
        }
    };
    const update = () => {
        if (starting || u.updating) return;
        if (!working) return void start();
        Alert.alert("Update Cavvy now?", `${working === 1 ? "A session is" : `${working} sessions are`} working, and the restart stops whatever is still running.`, [
            { text: "Cancel", style: "cancel" },
            { text: "Update", style: "destructive", onPress: () => void start() },
        ]);
    };
    const SHOWN = 6;
    return (
        <>
            <Group title="Updates" note={v.warn}>
                <Row label={v.title} detail={v.detail} busy={v.busy || asking} />
                {!v.busy && v.action ? <Row label="Check now" tone="accentText" disabled={asking} onPress={() => void check()} chevron={false} /> : null}
                {!v.busy && v.action === "update" ? <Row label="Update & restart" tone="accentText" busy={starting} onPress={update} chevron={false} /> : null}
            </Group>
            {!u.updating && u.failed ? <Note tone="danger">{u.failed}</Note> : null}
            {!u.updating && u.error ? <Note tone="danger">{u.error}</Note> : null}
            {!u.updating && u.changes?.length ? (
                <Group title="New on main" note={u.behind > SHOWN ? `and ${u.behind - SHOWN} more` : undefined}>
                    {u.changes.slice(0, SHOWN).map((c) => (
                        <Row key={c.hash} label={c.subject} detail={c.hash} mono />
                    ))}
                </Group>
            ) : null}
        </>
    );
}

/** A server's Cavvy, brought up to its Mac's by the Mac. */
function ServerUpdate({ m }: { m: Machine }) {
    const cfg = useStore(configs, (all) => all.find((c) => c.id === m.id));
    const name = cfg?.name ?? m.name;
    // The Mac that put this phone's key there: it's the one that updates the server.
    const macCfg = useStore(configs, (all) => all.find((c): c is MacConfig => c.kind === "mac" && cfg?.kind === "server" && c.id === cfg.mac));
    const mac = useMachine(macCfg?.id);
    const macPhase = usePhaseOf(mac);
    const updating = useStore(updatingServers, (all) => all.includes(name));
    const { data, reload } = useAsk<ServerSummary[]>(mac, "servers", (x) => x.call("servers.list", {}).then((r) => r.servers));
    const s = data?.find((x) => x.name === name);
    if (!macCfg) return null;
    if (macPhase !== "open" || !mac)
        return (
            <Group title="Updates">
                <Row label={`Connect to ${macCfg.name} to update`} tone="fg3" />
            </Group>
        );
    if (!s?.behind && !updating) return null;
    return (
        <Group title="Updates">
            <Row label="Runs another version of Cavvy" />
            <Row label={updating ? `Updating ${name}…` : "Update"} tone="accentText" busy={updating} onPress={() => void updateServer(mac, name, false, reload)} chevron={false} />
        </Group>
    );
}
