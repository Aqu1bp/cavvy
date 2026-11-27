// Settings, the second of Home's tabs (and a page of its own at /settings):
// first what the phone keeps itself (how it looks), then a row per machine
// leading to that machine's own settings, as its desktop Settings has them,
// then what spans the machines.

import { useEffect } from "react";
import { router } from "expo-router";
import { machines } from "../../state/app";
import { configs } from "../../state/registry";
import { look, LOOKS } from "../../state/appearance";
import type { Machine } from "../../state/machine";
import { useStore } from "../../state/store";
import { Group, Page, Row } from "../../settings/kit";
import { startPick } from "../../settings/cli";
import { phaseColor } from "../../sessions/MachinesPill";
import { linkWord, useMachineStatus } from "../../home/data";
import { markShown } from "../../ui/perf";
import { usePalette } from "../../ui/theme";
import { Laptop, Palette, Plus, Server, SquareTerminal, Trash2 } from "../../ui/icons";

const ORDER = { mac: 0, dev: 1, server: 2 } as const;

export default function Settings() {
    useEffect(() => markShown("settings"), []);
    return (
        <Page title="Settings">
            <SettingsList />
        </Page>
    );
}

/** What Settings lists, for its page and for Home's Settings tab. */
export function SettingsList() {
    const p = usePalette();
    const all = useStore(machines);
    const shown = useStore(look);
    const ordered = [...all].sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
    const cfg = useStore(configs);
    const pending = cfg.filter((c) => c.kind === "server" && c.state !== "ready" && !all.some((e) => e.machine.id === c.id));
    const icon = (I: typeof Palette) => <I size={19} color={p.fg2} strokeWidth={1.8} />;
    return (
        <>
            <Group title="This phone">
                <Row round icon={icon(Palette)} label="Appearance" value={LOOKS.find((l) => l.id === shown)?.label} onPress={() => router.push({ pathname: "/settings/choose", params: { kind: "appearance" } })} />
                {/* Notifications */}
            </Group>
            <Group title="Machines">
                {ordered.map((e) => (
                    <MachineRow key={e.machine.id} m={e.machine} />
                ))}
                {/* Servers the Mac is still setting up for this phone (or can't): listed, grey, so their sheet can say why. */}
                {pending.map((c) => (
                    <Row key={c.id} round icon={<Server size={19} color={p.fg3} strokeWidth={1.8} />} badge={p.fg4} label={c.name} detail="Being set up" onPress={() => router.push({ pathname: "/machine", params: { id: c.id } })} />
                ))}
                <Row round icon={<Plus size={19} color={p.accent} strokeWidth={2} />} label="Add a Mac" tone="accent" onPress={() => router.push("/add")} />
            </Group>
            {ordered.length ? (
                <Group>
                    <Row round icon={icon(Trash2)} label="Recently deleted" onPress={() => router.push("/settings/deleted")} />
                    <Row
                        round
                        icon={icon(SquareTerminal)}
                        label="Continue from your terminal"
                        onPress={() => {
                            startPick();
                            router.push("/settings/cli");
                        }}
                    />
                </Group>
            ) : null}
        </>
    );
}

function MachineRow({ m }: { m: Machine }) {
    const p = usePalette();
    const st = useMachineStatus(m);
    const Icon = m.kind === "server" ? Server : Laptop;
    return (
        <Row
            round
            icon={<Icon size={19} color={p.fg2} strokeWidth={1.8} />}
            badge={phaseColor(p, st.phase)}
            label={m.name}
            detail={linkWord(st)}
            a11y={`${m.name}, ${linkWord(st)}`}
            onPress={() => router.push({ pathname: "/settings/machine", params: { id: m.id } })}
        />
    );
}
