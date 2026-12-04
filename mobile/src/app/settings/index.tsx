// Settings, from the gear on Home: the machines first (how each stands, where
// its plans' limits are, and a row to its own settings, as its desktop
// Settings has them), with the way to add one; then how the phone looks; then
// what spans the machines; then the app itself.

import { useEffect } from "react";
import { router } from "expo-router";
import Constants from "expo-constants";
import { machines } from "../../state/app";
import { configs } from "../../state/registry";
import { look, LOOKS, type Look } from "../../state/appearance";
import type { Machine } from "../../state/machine";
import { useStore } from "../../state/store";
import { Group, Page, Row } from "../../settings/kit";
import { MachineLimits } from "../../settings/limits";
import { startPick } from "../../settings/cli";
import { phaseColor } from "../../sessions/MachinesPill";
import { linkWord, useMachineStatus } from "../../home/data";
import { Mark } from "../../ui/Mark";
import { markShown } from "../../ui/perf";
import { Segmented } from "../../ui/Segmented";
import { usePalette } from "../../ui/theme";
import { Laptop, Monitor, Moon, QrCode, Server, SquareTerminal, Sun, Trash2 } from "../../ui/icons";

const ORDER = { mac: 0, dev: 1, server: 2 } as const;
const LOOK_ICON = { system: Monitor, light: Sun, dark: Moon } as const;

export default function Settings() {
    useEffect(() => markShown("settings"), []);
    return (
        <Page title="Settings">
            <SettingsList />
        </Page>
    );
}

/** What Settings lists. */
export function SettingsList() {
    const p = usePalette();
    const all = useStore(machines);
    const shown = useStore(look);
    const ordered = [...all].sort((a, b) => ORDER[a.kind] - ORDER[b.kind]);
    const cfg = useStore(configs);
    const pending = cfg.filter((c) => c.kind === "server" && c.state !== "ready" && !all.some((e) => e.machine.id === c.id));
    const icon = (I: typeof Laptop) => <I size={18} color={p.fg2} strokeWidth={2} />;
    return (
        <>
            <Group title="Machines">
                {ordered.map((e) => (
                    <MachineRow key={e.machine.id} m={e.machine} />
                ))}
                {/* Servers the Mac is still setting up for this phone (or can't): listed, grey, so their sheet can say why. */}
                {pending.map((c) => (
                    <Row key={c.id} round icon={<Server size={18} color={p.fg3} strokeWidth={2} />} badge={p.fg4} label={c.name} detail="Being set up" onPress={() => router.push({ pathname: "/machine", params: { id: c.id } })} />
                ))}
                <Row round icon={icon(QrCode)} label="Add a Mac" detail="Scan the code Cavvy shows on it" onPress={() => router.push("/add")} />
            </Group>
            <Group title="Appearance" bare>
                <Segmented<Look>
                    label="Appearance"
                    value={shown}
                    onChange={(l) => look.set(l)}
                    options={LOOKS.map((l) => {
                        const I = LOOK_ICON[l.id];
                        return { value: l.id, label: l.label, icon: (color: string) => <I size={15} color={color} strokeWidth={2} /> };
                    })}
                />
            </Group>
            {ordered.length ? (
                <Group title="Sessions">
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
            <Group title="About" note="Your code stays on your machines.">
                <Row round icon={<Mark size={20} />} label="Cavvy for iPhone" detail={`Version ${Constants.expoConfig?.version ?? "0.1.0"}`} />
            </Group>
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
            icon={<Icon size={18} color={st.phase === "open" ? p.fg2 : p.fg3} strokeWidth={2} />}
            badge={phaseColor(p, st.phase)}
            label={m.name}
            detail={linkWord(st)}
            a11y={`${m.name}, ${linkWord(st)}`}
            onPress={() => router.push({ pathname: "/settings/machine", params: { id: m.id } })}
            below={<MachineLimits m={m} />}
        />
    );
}
