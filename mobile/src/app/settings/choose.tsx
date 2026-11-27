// A setting's few choices, in a sheet: the one in use ticked; picking one
// takes effect at once and closes the sheet. How the phone looks, and a
// machine's choices from General (permission mode, messages sent while
// working, compacting while idle, web search); and the machine Continue from
// your terminal looks on.

import { useEffect } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { MODE_LABELS, type GuiSettings, type PermissionModeId } from "@shared/protocol";
import { machines, settings } from "../../state/app";
import { look, LOOKS } from "../../state/appearance";
import { useStore } from "../../state/store";
import { modeTone } from "../../composer/Composer";
import { cliPick, pickCliMachine } from "../../settings/cli";
import { updateSettings, useMachine, usePhaseOf } from "../../settings/data";
import type { Machine } from "../../state/machine";
import { FOLLOW_UP, IDLE, idleOf, WEB_SEARCH } from "../../settings/options";
import { Choice } from "../../ui/Choice";
import { markShown } from "../../ui/perf";
import { SheetHeader } from "../../ui/Sheet";
import { usePalette } from "../../ui/theme";
import { Laptop, Server } from "../../ui/icons";

const MODES: PermissionModeId[] = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"];

export default function Choose() {
    const { kind, id } = useLocalSearchParams<{ kind: string; id?: string }>();
    const insets = useSafeAreaInsets();
    useEffect(() => markShown(`${kind} sheet`), [kind]);
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            {kind === "appearance" ? <AppearanceSheet /> : kind === "cliMachine" ? <CliMachine /> : <MachineChoice kind={kind ?? ""} id={id ?? ""} />}
        </View>
    );
}

const tick = () => void Haptics.selectionAsync().catch(() => undefined);

function AppearanceSheet() {
    const now = useStore(look);
    return (
        <View>
            <SheetHeader title="Appearance" />
            {LOOKS.map((l) => (
                <Choice
                    key={l.id}
                    label={l.label}
                    on={now === l.id}
                    onPress={() => {
                        tick();
                        look.set(l.id);
                        router.back();
                    }}
                />
            ))}
        </View>
    );
}

function CliMachine() {
    const all = useStore(machines);
    const now = useStore(cliPick, (x) => x.machineId);
    return (
        <View>
            <SheetHeader title="Machine" />
            {all.map((e) => (
                <CliMachineChoice key={e.machine.id} m={e.machine} on={now === e.machine.id} />
            ))}
        </View>
    );
}

function CliMachineChoice({ m, on }: { m: Machine; on: boolean }) {
    const p = usePalette();
    const phase = usePhaseOf(m);
    const Icon = m.kind === "server" ? Server : Laptop;
    return (
        <Choice
            label={m.name}
            detail={phase === "open" ? undefined : "Not connected"}
            icon={<Icon size={20} color={p.fg2} strokeWidth={1.8} />}
            on={on}
            onPress={() => {
                tick();
                pickCliMachine(m.id);
                router.back();
            }}
        />
    );
}

function MachineChoice({ kind, id }: { kind: string; id: string }) {
    const p = usePalette();
    const m = useMachine(id);
    const s = useStore(settings, (all) => all[id]);
    if (!m) return <SheetHeader title="Not connected" />;
    const set = (patch: GuiSettings) => {
        tick();
        router.back();
        void updateSettings(m, patch);
    };
    if (kind === "mode") {
        const now = s?.defaultMode ?? "default";
        return (
            <View>
                <SheetHeader title="Permission mode" />
                {MODES.filter((x) => x !== "bypassPermissions" || s?.allowBypass || s?.bypassAlways || now === x).map((x) => (
                    <Choice
                        key={x}
                        label={MODE_LABELS[x].label}
                        detail={MODE_LABELS[x].description}
                        tone={x === "default" ? undefined : modeTone(p, x)}
                        on={now === x}
                        onPress={() => set({ defaultMode: x })}
                    />
                ))}
            </View>
        );
    }
    if (kind === "followUp") {
        const now = s?.followUpBehavior ?? "steer";
        return (
            <View>
                <SheetHeader title="Messages sent while working" />
                {FOLLOW_UP.map((x) => (
                    <Choice key={x.id} label={x.label} on={now === x.id} onPress={() => set({ followUpBehavior: x.id })} />
                ))}
            </View>
        );
    }
    if (kind === "idle") {
        const now = idleOf(s);
        return (
            <View>
                <SheetHeader title="Compact while idle" />
                {IDLE.map((x) => (
                    <Choice key={x.id} label={x.label} on={now === x.id} onPress={() => set({ idleCompaction: x.id === "always" ? "always" : x.id === "off" ? false : true })} />
                ))}
            </View>
        );
    }
    if (kind === "webSearch") {
        const now = s?.webSearch ?? "auto";
        return (
            <View>
                <SheetHeader title="Web search" />
                {WEB_SEARCH.map((x) => (
                    <Choice key={x.id} label={x.label} on={now === x.id} onPress={() => set({ webSearch: x.id })} />
                ))}
            </View>
        );
    }
    return null;
}
