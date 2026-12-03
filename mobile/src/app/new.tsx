// A new session: an empty screen that asks what to work on, and at the bottom,
// under the thumb, where it runs (a chip for the machine, one for the folder,
// each opening its sheet) over the message box with what runs it (the model and
// the mode). Sending starts it and opens it in this screen's place.

import { effortOf, takesEffort } from "../../../gui/src/lib/effort";
import { useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, View } from "react-native";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import type { ModelSummary, ProviderModels } from "@shared/protocol";
import { machines, models, openSession, readSettings, say, seedSession, settings } from "../state/app";
import { draft, lastUsed, remember } from "../state/draft";
import type { MachineStatus } from "../state/machine";
import { RpcError } from "../state/machine";
import { Store, useStore } from "../state/store";
import { phaseColor } from "../sessions/MachinesPill";
import { sessionHref } from "../sessions/SessionRow";
import { ModeChip, ModelButton, SendButton } from "../composer/Composer";
import { shortModel } from "../composer/models";
import { Button } from "../ui/Button";
import { namedSettings } from "../sessions/TrustCard";
import { Glass } from "../ui/Glass";
import { Mark } from "../ui/Mark";
import { Round, ROUND } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { ChevronLeft, Columns2, Folder, Laptop, Server } from "../ui/icons";
import { markShown } from "../ui/perf";
import { useToastFloor } from "../ui/Toast";

const NOT_YET = new Store<MachineStatus>({ phase: "connecting", attempt: 0 });

export default function NewSession() {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const navigation = useNavigation();
    const [bar, setBar] = useState(0);
    useToastFloor(bar);
    const all = useStore(machines);
    const d = useStore(draft);
    const machine = all.find((m) => m.machine.id === d.machineId)?.machine;
    const phase = useStore(machine?.status ?? NOT_YET, (st) => st.phase);
    const away = useStore(machine?.status ?? NOT_YET, (st) => (st.phase === "open" ? undefined : (st.problem?.message ?? "Connecting…")));
    const [text, setText] = useState("");
    const [starting, setStarting] = useState(false);
    const machineSettings = useStore(settings, (s) => (d.machineId ? s[d.machineId] : undefined));
    const list = useStore(models, (m) => (d.machineId ? m[d.machineId] : undefined));
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    /** Started from a machine (its "+" on Home): that machine, whatever was used last. */
    const { machine: on } = useLocalSearchParams<{ machine?: string }>();

    // Each new session starts where the last one did: that machine, if it's still here, and its folder.
    useEffect(() => {
        const ms = machines.get();
        const last = lastUsed.get();
        const id = (ms.find((m) => m.machine.id === on) ?? ms.find((m) => m.machine.id === last.machineId) ?? ms.find((m) => m.machine.open) ?? ms[0])?.machine.id;
        draft.set({ machineId: id, cwd: id ? last.cwd[id] : undefined });
        markShown("new session");
    }, []);
    // The keyboard comes up once the screen has slid in: during the slide it would stutter it.
    useEffect(() => navigation.addListener("transitionEnd" as never, () => input.current?.focus()), [navigation]);
    useEffect(() => {
        if (!machine) return;
        const load = () => {
            machine
                .call("projects.recent", {})
                .then((r) => {
                    const shown = r.filter((x) => x.exists);
                    draft.set((x) => (x.machineId !== machine.id ? x : { ...x, projects: shown, cwd: x.cwd ?? shown[0]?.path }));
                })
                .catch(() => draft.set((x) => (x.machineId !== machine.id ? x : { ...x, projects: x.projects ?? [] })));
            machine
                .call("models.list", {})
                .then((r) => models.set((m) => ({ ...m, [machine.id]: r })))
                .catch(() => undefined);
            readSettings(machine);
        };
        return machine.onOpen(load);
    }, [machine]);

    const chosenModel = d.model ?? findModel(list, machineSettings?.model);
    const chosenMode = d.mode ?? machineSettings?.defaultMode ?? "default";
    const project = d.projects?.find((x) => x.path === d.cwd);
    const folderName = d.cwd ? (project?.name ?? d.cwd.split("/").filter(Boolean).pop() ?? d.cwd) : undefined;
    const can = !!text.trim() && !!d.cwd && !starting && !!machine?.open;

    /** `trust`: the answer to "Do you trust this folder?", told to the machine first. */
    const start = async (trust?: boolean) => {
        const cwd = d.cwd;
        if (!machine || !cwd || !text.trim() || starting) return;
        setStarting(true);
        try {
            if (trust !== undefined) await machine.call("projects.trust", { path: cwd, trust });
            const snap = await machine.call("session.create", { cwd, ...(chosenModel ? { model: chosenModel.ref } : {}), mode: chosenMode });
            remember(machine.id, cwd);
            if (d.effort) void machine.call("session.setEffort", { id: snap.state.id, effort: d.effort }).catch(() => undefined);
            const key = seedSession(machine, snap);
            const prompt = text.trim();
            // To the session at once, in this screen's place; the message goes while it opens. One that doesn't arrive waits in its box.
            router.replace(sessionHref(key));
            machine.call("session.send", { id: snap.state.id, text: prompt }).catch((e: Error) => {
                openSession(key)?.draftBack.set({ text: prompt, after: false, at: Date.now() });
                say(e.message || "Couldn't send", "error");
            });
        } catch (e) {
            setStarting(false);
            if (e instanceof RpcError && e.code === "needs_trust") {
                const found = namedSettings(e.message);
                Alert.alert("Do you trust this folder?", `${folderName ?? cwd} has settings${found.length ? ` (${found.join(", ")})` : ""} that can run commands on ${machine.name}.`, [
                    { text: "Trust this folder", onPress: () => void start(true) },
                    { text: "Open without them", onPress: () => void start(false) },
                    { text: "Cancel", style: "cancel" },
                ]);
                return;
            }
            say((e as Error).message || "Couldn't start", "error");
        }
    };

    const MachineIcon = machine?.kind === "server" ? Server : Laptop;
    return (
        <Screen>
            <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={-insets.bottom + 6} style={{ flex: 1 }}>
                <View style={{ height: insets.top + 6 + ROUND, paddingTop: insets.top + 6, paddingHorizontal: 16, flexDirection: "row", justifyContent: "space-between" }}>
                    <Round accessibilityLabel="Back" onPress={() => router.back()}>
                        <ChevronLeft size={24} color={p.fg} strokeWidth={2.1} style={{ marginLeft: -2 }} />
                    </Round>
                    {/* The same task to several models (app/compare.tsx), as the desktop's Compare models. */}
                    {all.length ? (
                        <Round accessibilityLabel="Compare models" onPress={() => router.push({ pathname: "/compare" as never, params: { text } })}>
                            <Columns2 size={20} color={p.fg} strokeWidth={1.9} />
                        </Round>
                    ) : null}
                </View>
                <View style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 28, gap: 18 }}>
                    <Mark size={40} />
                    <T accessibilityRole="header" style={{ fontSize: 26, lineHeight: 31, fontWeight: "700", letterSpacing: -0.6, color: p.fg, textAlign: "center" }}>
                        What should we work on?
                    </T>
                </View>
                <View style={{ paddingHorizontal: 12, paddingBottom: insets.bottom + 6, gap: 10 }} onLayout={(e) => setBar(e.nativeEvent.layout.height)}>
                    {!all.length ? (
                        // Nothing to start a session on yet: say so, and the way to add one, rather than chips that wait.
                        <View style={{ alignItems: "center", gap: 14, paddingBottom: 18 }}>
                            <T v="sub" tone="fg3" style={{ textAlign: "center" }}>
                                Add a Mac to start a session.
                            </T>
                            <Button kind="ink" label="Add a Mac" onPress={() => router.push("/add")} style={{ alignSelf: "stretch" }} />
                        </View>
                    ) : null}
                    {!all.length ? null : away && machine ? (
                        <T v="sub" tone="warn" numberOfLines={2} style={{ paddingHorizontal: 8 }}>
                            {machine.name}: {away}
                        </T>
                    ) : null}
                    {!all.length ? null : (
                        <View style={{ flexDirection: "row", gap: 8 }}>
                            <Pick
                                label={machine?.name ?? "Machine"}
                                a11y={`Machine: ${machine?.name ?? "none"}`}
                                icon={<MachineIcon size={18} color={p.fg2} strokeWidth={1.9} />}
                                dot={machine && phase !== "open" ? phaseColor(p, phase) : undefined}
                                onPress={() => router.push({ pathname: "/pick", params: { kind: "machine" } })}
                            />
                            <Pick
                                // A machine that isn't connected has no folders to list: the line above says why, nothing waits here.
                                label={
                                    folderName
                                        ? [folderName, project?.branch === "main" || project?.branch === "master" ? undefined : project?.branch].filter(Boolean).join(" · ")
                                        : d.projects
                                          ? "Choose a folder"
                                          : phase === "open"
                                            ? ""
                                            : "Folder"
                                }
                                a11y={`Folder: ${folderName ?? "none"}`}
                                icon={d.projects || d.cwd || phase !== "open" ? <Folder size={18} color={p.fg2} strokeWidth={1.9} /> : <ActivityIndicator size="small" color={p.fg3} />}
                                grow
                                disabled={!machine}
                                onPress={() => router.push("/folder")}
                            />
                        </View>
                    )}
                    {!all.length ? null : (
                        <Glass radius={28} style={{ paddingTop: 6 }}>
                            <TextInput
                                ref={input}
                                value={text}
                                onChangeText={setText}
                                multiline
                                placeholder="Describe a task or ask a question"
                                placeholderTextColor={p.fg3}
                                accessibilityLabel="What should it do?"
                                style={{ color: p.fg, fontSize: 17, lineHeight: 23, maxHeight: 170, minHeight: 52, paddingHorizontal: 18, paddingTop: 10, paddingBottom: 8 }}
                            />
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 10, paddingBottom: 10 }}>
                                <ModelButton
                                    label={chosenModel ? shortModel(chosenModel) : "Model"}
                                    effort={takesEffort(chosenModel) ? effortOf(d.effort) : undefined}
                                    onPress={() => router.push({ pathname: "/model", params: { draft: "1" } })}
                                />
                                <ModeChip mode={chosenMode} onPress={() => router.push({ pathname: "/pick", params: { kind: "mode", draft: "1" } })} />
                                <View style={{ flex: 1 }} />
                                <SendButton kind="send" label="Start" on={can} busy={starting} onPress={() => void start()} />
                            </View>
                        </Glass>
                    )}
                </View>
            </KeyboardAvoidingView>
        </Screen>
    );
}

function findModel(list: ProviderModels[] | undefined, ref?: string): ModelSummary | undefined {
    if (!list || !ref) return undefined;
    for (const g of list) for (const m of g.models) if (m.ref === ref) return m;
    return undefined;
}

/** Where it runs: a chip that opens its sheet. */
function Pick({ label, a11y, icon, dot, grow, disabled, onPress }: { label: string; a11y: string; icon: React.ReactNode; dot?: string; grow?: boolean; disabled?: boolean; onPress: () => void }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={a11y}
            disabled={disabled}
            onPress={onPress}
            style={{
                height: 42,
                flexShrink: 1,
                maxWidth: grow ? undefined : "55%",
                paddingHorizontal: 15,
                borderRadius: 21,
                flexDirection: "row",
                alignItems: "center",
                gap: 8,
                backgroundColor: p.ctl,
                borderWidth: hairline,
                borderColor: p.ctlStroke,
            }}
        >
            <View>
                {icon}
                {dot ? <View style={{ position: "absolute", right: -3, bottom: -2, width: 9, height: 9, borderRadius: 5, backgroundColor: dot, borderWidth: 1.5, borderColor: p.ctl }} /> : null}
            </View>
            <T v="sub" tone="fg" numberOfLines={1} style={{ flexShrink: 1 }}>
                {label}
            </T>
        </Tap>
    );
}
