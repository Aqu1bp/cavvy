// The small sheets: the list's filter; a session's menu, its rename and its
// permission mode; a message waiting to go; and, for a new session, which
// machine. (The model, a folder and a call's details have sheets of their own.)

import { useEffect, useState } from "react";
import { View } from "react-native";
import { field, TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { MODE_LABELS, type PermissionModeId } from "@shared/protocol";
import { queueRow } from "../../../gui/src/lib/queue";
import { machines, openSession, rowByKey, say, settings } from "../state/app";
import { draft, pickMachine } from "../state/draft";
import { useStore } from "../state/store";
import { MODE_ICON, modeTone } from "../composer/Composer";
import { editQueued, moveQueued, removeQueued, sendQueuedNow } from "../composer/queued";
import { queuedLine } from "../composer/UpNext";
import { phaseColor, usePhase } from "../sessions/MachinesPill";
import type { Machine } from "../state/machine";
import { Button } from "../ui/Button";
import { Choice, Tile } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { hairline, radius, usePalette } from "../ui/theme";
import { ArrowUp, ChevronDown, ChevronUp, CornerDownRight, Laptop, PenLine, Plus, Server, Trash2 } from "../ui/icons";

export default function Pick() {
    const { kind, key: raw, qid, draft: forDraft } = useLocalSearchParams<{ kind: string; key?: string; qid?: string; draft?: string }>();
    const key = decodeURIComponent(raw ?? "");
    const insets = useSafeAreaInsets();
    useEffect(() => markShown(`${kind} sheet`), [kind]);
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            {kind === "rename" ? (
                <RenameSheet sessionKey={key} />
            ) : kind === "machine" ? (
                <MachinePick />
            ) : kind === "mode" ? (
                forDraft ? (
                    <DraftModeSheet />
                ) : (
                    <ModeSheet sessionKey={key} />
                )
            ) : kind === "queued" ? (
                <QueuedSheet sessionKey={key} queueId={Number(qid)} />
            ) : null}
        </View>
    );
}

function RenameSheet({ sessionKey }: { sessionKey: string }) {
    const p = usePalette();
    const s = openSession(sessionKey);
    const row = rowByKey(sessionKey);
    const [name, setName] = useState(s?.store.get().view?.state.title || row?.title || "");
    if (!s) return null;
    const save = () => {
        const title = name.trim();
        router.back();
        if (title) void s.machine.call("session.rename", { id: s.id, title }).catch((e: Error) => say(e.message || "Couldn't rename", "error"));
    };
    return (
        <View>
            <SheetHeader title="Rename" />
            <View style={{ paddingHorizontal: 16, paddingTop: 2, gap: 12 }}>
                <TextInput
                    value={name}
                    onChangeText={setName}
                    autoFocus
                    selectTextOnFocus
                    returnKeyType="done"
                    onSubmitEditing={save}
                    accessibilityLabel="Session name"
                    style={field(p)}
                />
                <Button kind="ink" size="lg" label="Rename" disabled={!name.trim()} onPress={save} />
            </View>
        </View>
    );
}

const MODES: PermissionModeId[] = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"];

/** A mode's sign in its colour, in a soft square. */
export function ModeTile({ mode, on }: { mode: PermissionModeId; on?: boolean }) {
    const p = usePalette();
    const Icon = MODE_ICON[mode];
    return (
        <Tile on={on}>
            <Icon size={18} color={modeTone(p, mode)} strokeWidth={2} />
        </Tile>
    );
}

function ModeSheet({ sessionKey }: { sessionKey: string }) {
    const p = usePalette();
    const s = openSession(sessionKey);
    const view = useStore(s!.store, (x) => x.view);
    if (!s || !view) return null;
    return (
        <View>
            <SheetHeader title="Permissions" />
            {MODES.filter((m) => m !== "bypassPermissions" || view.state.bypassAllowed || view.state.mode === m).map((m) => (
                <Choice
                    key={m}
                    label={MODE_LABELS[m].label}
                    detail={MODE_LABELS[m].description}
                    icon={<ModeTile mode={m} on={view.state.mode === m} />}
                    on={view.state.mode === m}
                    onPress={() => {
                        void Haptics.selectionAsync().catch(() => undefined);
                        void s.machine.call("session.setMode", { id: s.id, mode: m }).catch((e: Error) => say(e.message, "error"));
                        router.back();
                    }}
                />
            ))}
        </View>
    );
}

/** The mode a new session starts in: the machine's default until one is picked. */
function DraftModeSheet() {
    const p = usePalette();
    const d = useStore(draft);
    const machineSettings = useStore(settings, (s) => (d.machineId ? s[d.machineId] : undefined));
    const chosen = d.mode ?? machineSettings?.defaultMode ?? "default";
    return (
        <View>
            <SheetHeader title="Permissions" />
            {MODES.filter((m) => m !== "bypassPermissions" || machineSettings?.allowBypass || machineSettings?.bypassAlways).map((m) => (
                <Choice
                    key={m}
                    label={MODE_LABELS[m].label}
                    detail={MODE_LABELS[m].description}
                    icon={<ModeTile mode={m} on={chosen === m} />}
                    on={chosen === m}
                    onPress={() => {
                        void Haptics.selectionAsync().catch(() => undefined);
                        draft.set((x) => ({ ...x, mode: m }));
                        router.back();
                    }}
                />
            ))}
        </View>
    );
}

/** Where a new session runs. */
function MachinePick() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const all = useStore(machines);
    const d = useStore(draft);
    return (
        <View>
            <SheetHeader title="Machine" />
            {/* None yet: say so; the way to add one is always last. */}
            {all.length ? null : (
                <T v="small" tone="fg3" style={{ paddingHorizontal: 20, paddingTop: 4, paddingBottom: 10 }}>
                    No machines yet.
                </T>
            )}
            {all.map((e) => (
                <MachineChoice key={e.machine.id} m={e.machine} on={e.machine.id === d.machineId} />
            ))}
            <Choice
                label="Add a Mac"
                icon={
                    <Tile>
                        <Plus size={18} color={p.fg2} strokeWidth={2} />
                    </Tile>
                }
                onPress={() => router.replace("/add")}
            />
            <View style={{ height: insets.bottom + 8 }} />
        </View>
    );
}

function MachineChoice({ m, on }: { m: Machine; on: boolean }) {
    const p = usePalette();
    const phase = usePhase(m);
    const Icon = m.kind === "server" ? Server : Laptop;
    return (
        <Choice
            label={m.name}
            detail={phase === "open" ? undefined : phase === "needs-you" ? (m.status.get().problem?.message ?? "Needs you") : "Connecting…"}
            icon={
                <Tile on={on}>
                    <Icon size={18} color={phase === "open" ? p.fg2 : p.fg3} strokeWidth={2} />
                    <View style={{ position: "absolute", right: -2, bottom: -2, width: 11, height: 11, borderRadius: 5.5, backgroundColor: phaseColor(p, phase), borderWidth: 2, borderColor: on ? p.accentSoft : p.sheet }} />
                </Tile>
            }
            on={on}
            onPress={() => {
                void Haptics.selectionAsync().catch(() => undefined);
                pickMachine(m.id);
                router.back();
            }}
        />
    );
}


/** A message waiting to go: steer it in now (or send it, idle), edit it, or take it out. */
function QueuedSheet({ sessionKey, queueId }: { sessionKey: string; queueId: number }) {
    const p = usePalette();
    const s = openSession(sessionKey);
    const state = useStore(s!.store, (x) => x.view?.state);
    const i = state?.queueIds.indexOf(queueId) ?? -1;
    // Gone while the sheet was up (the turn took it): nothing left to do with it.
    useEffect(() => {
        if (i < 0) router.back();
    }, [i < 0]);
    if (!s || !state || i < 0) return null;
    const info = queueRow(state.queuedModes?.[i], state.busy, state.queuedWhy?.[i]);
    const act = (fn: () => Promise<void>) => {
        router.back();
        void fn();
    };
    return (
        <View>
            <SheetHeader title="Up next" />
            <T v="body" tone="fg2" numberOfLines={4} style={{ paddingHorizontal: 20, marginTop: -4, paddingBottom: 10, fontSize: 15, lineHeight: 22 }}>
                {queuedLine(state, i)}
            </T>
            {info.action ? (
                <Choice
                    label={info.action.label}
                    icon={info.action.label === "Steer" ? <CornerDownRight size={20} color={p.fg2} /> : <ArrowUp size={20} color={p.fg2} />}
                    onPress={() => act(() => sendQueuedNow(s, queueId))}
                />
            ) : null}
            {i > 0 ? <Choice label="Move up" icon={<ChevronUp size={20} color={p.fg2} />} onPress={() => act(() => moveQueued(s, queueId, i - 1))} /> : null}
            {i < state.queueIds.length - 1 ? <Choice label="Move down" icon={<ChevronDown size={20} color={p.fg2} />} onPress={() => act(() => moveQueued(s, queueId, i + 1))} /> : null}
            <Choice label="Edit" icon={<PenLine size={20} color={p.fg2} />} onPress={() => act(() => editQueued(s, queueId))} />
            <Choice label="Remove" tone={p.danger} icon={<Trash2 size={20} color={p.danger} />} onPress={() => act(() => removeQueued(s, queueId))} />
        </View>
    );
}
