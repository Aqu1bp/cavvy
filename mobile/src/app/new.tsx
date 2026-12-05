// A new session, as the desktop's: an empty conversation asking what to work
// on, and at the bottom, under the thumb, where it runs (the machine and the
// folder, each a tap from its picker) over the message box with what runs it
// (the model and the mode) and its send button. Starting opens the session in
// this screen's place.

import { effortOf, takesEffort } from "../../../gui/src/lib/effort";
import { useEffect, useRef, useState } from "react";
import { ActionSheetIOS, Alert, Platform, ScrollView, View } from "react-native";
import * as Haptics from "expo-haptics";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams, useNavigation } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import type { ModelSummary, ProviderModels } from "@shared/protocol";
import { machines, models, openSession, readSettings, say, seedSession, settings } from "../state/app";
import { draft, lastFolder, lastUsed, pickMachine, remember } from "../state/draft";
import { onceEach, serverOf, settleFolder } from "../sessions/last-folder";
import type { Machine, MachineStatus } from "../state/machine";
import { RpcError } from "../state/machine";
import { Store, useStore } from "../state/store";
import { phaseColor } from "../sessions/MachinesPill";
import { sessionHref } from "../sessions/SessionRow";
import { ModeChip, ModelButton, SendButton } from "../composer/Composer";
import { shortModel } from "../composer/models";
import { Button } from "../ui/Button";
import { namedSettings } from "../sessions/TrustCard";
import { planNew, startProblem, takesIntent } from "../sessions/new-session";
import { Glass, GlassFill } from "../ui/Glass";
import { NavBar } from "../ui/NavBar";
import { Round } from "../ui/Round";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { radius, usePalette } from "../ui/theme";
import { ChevronDown, Columns2, Folder, GitBranch, Laptop, Server } from "../ui/icons";
import { markShown } from "../ui/perf";
import { usePlanLimits } from "../settings/limits";
import { useProviders } from "../settings/data";
import { accountFor, homePill, limitModel, meterFor } from "../composer/limit-words";
import { useNow } from "../ui/useNow";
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
        draft.set({ machineId: id, cwd: id ? lastFolder(id) : undefined });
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
                    const shown = onceEach(r.filter((x) => x.exists), machine.hello?.platform);
                    // The folder kept from last time, until another is picked here: as this machine names it, if it's still the same Cavvy.
                    const kept = lastUsed.get().cwd[machine.id];
                    draft.set((x) => (x.machineId !== machine.id ? x : { ...x, projects: shown, cwd: x.cwd === undefined || x.cwd === lastFolder(machine.id) ? settleFolder(kept, shown, machine.hello) : x.cwd }));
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
    // The folder chosen, as its machine sees it; asked again when it reconnects.
    useEffect(() => {
        const cwd = d.cwd;
        if (!machine || !cwd) return;
        return machine.onOpen(() => {
            machine
                .call("projects.inspect", { path: cwd })
                .then((i) => draft.set((x) => (x.machineId !== machine.id || x.cwd !== cwd ? x : { ...x, inspected: { cwd, own: !!i.ownWorktree, ...(i.startMode ? { mode: i.startMode } : {}) } })))
                .catch(() => undefined);
        });
    }, [machine, d.cwd]);

    const chosenModel = d.model ?? findModel(list, machineSettings?.model);
    // The chosen model's plan, near or at its limit: said before the session starts, as the desktop's Home does.
    const limits = usePlanLimits(machine);
    const providers = useProviders(machine).data;
    const now = useNow(60_000);
    const account = chosenModel ? accountFor(chosenModel.provider, providers) : undefined;
    const pill = chosenModel && account ? homePill(meterFor(limits, chosenModel.provider, account, now), limitModel(chosenModel, account), providers?.find((x) => x.id === chosenModel.provider), account) : undefined;
    // What the machine says of the folder: a worktree of its own offered there, the mode a session there starts in.
    const inspected = d.inspected?.cwd === d.cwd ? d.inspected : undefined;
    const own = !!inspected?.own;
    const ownHere = own && d.direct !== d.cwd;
    // The mode it starts in: the one picked, else the project's own (the machine says), else the machine's default.
    const chosenMode = d.mode ?? inspected?.mode ?? machineSettings?.defaultMode ?? "default";
    const project = d.projects?.find((x) => x.path === d.cwd);
    const folderName = d.cwd ? (project?.name ?? d.cwd.split("/").filter(Boolean).pop() ?? d.cwd) : undefined;
    const can = !!text.trim() && !!d.cwd && !starting && !!machine?.open;

    /**
     * `trust`: the answer to "Do you trust this folder?" (for `folder`, the one the machine named: the main checkout a
     * worktree is made from, say), told to the machine first. `literal`: "Send as message" after "Unknown command".
     */
    const start = async (o: { trust?: boolean; folder?: string; literal?: boolean } = {}) => {
        const cwd = d.cwd;
        if (!machine || !cwd || !text.trim() || starting) return;
        setStarting(true);
        const prompt = text.trim();
        const plan = planNew(
            { cwd, model: chosenModel?.ref, mode: d.mode, effort: d.effort, text: prompt, literal: o.literal, direct: d.direct === cwd, ownOffered: own },
            takesIntent(machine.hello),
        );
        try {
            if (o.trust !== undefined) await machine.call("projects.trust", { path: o.folder ?? cwd, trust: o.trust });
            if (plan.kind === "intent") {
                // Made, worktree and all, with the message in it: refused as a whole (the message stays here) or not at all.
                const snap = await machine.call("session.create", plan.create, 120_000);
                remember(machine.id, cwd, serverOf(machine.hello));
                router.replace(sessionHref(seedSession(machine, snap)));
                return;
            }
            // An older machine. A typo'd /command doesn't start a session there either.
            if (plan.check) await machine.call("commands.list", { cwd, command: plan.check });
            const snap = await machine.call("session.create", plan.create, 120_000);
            remember(machine.id, cwd, serverOf(machine.hello));
            if (plan.effort) await machine.call("session.setEffort", { id: snap.state.id, effort: plan.effort }).catch(() => undefined);
            const key = seedSession(machine, snap);
            // To the session at once, in this screen's place; the message goes while it opens. One that doesn't arrive waits in its box.
            router.replace(sessionHref(key));
            machine.call("session.send", { id: snap.state.id, ...plan.send }).catch((e: Error) => {
                openSession(key)?.draftBack.set({ text: prompt, after: false, at: Date.now() });
                say(e.message || "Couldn't send", "error");
            });
        } catch (e) {
            setStarting(false);
            const code = e instanceof RpcError ? e.code : undefined;
            if (code === "needs_trust") {
                const folder = (e as RpcError).folder;
                const found = namedSettings((e as Error).message);
                const where = folder && folder !== cwd ? (folder.split("/").filter(Boolean).pop() ?? folder) : (folderName ?? cwd);
                // Named by the machine (the repository's Git configuration a new worktree's checkout runs): only trusting it goes on.
                Alert.alert(
                    "Do you trust this folder?",
                    `${where} has settings${found.length ? ` (${found.join(", ")})` : ""} that can run commands on ${machine.name}.`,
                    folder && folder !== cwd
                        ? [
                              { text: "Trust this folder", onPress: () => void start({ ...o, trust: true, folder }) },
                              { text: "Cancel", style: "cancel" },
                          ]
                        : [
                              { text: "Trust this folder", onPress: () => void start({ ...o, trust: true, folder }) },
                              { text: "Open without them", onPress: () => void start({ ...o, trust: false, folder }) },
                              { text: "Cancel", style: "cancel" },
                          ],
                );
                return;
            }
            if (code === "unknown_command") {
                // The message stays in the box; sent as it is, if that's what was meant.
                say((e as Error).message || "Unknown command", "info", { label: "Send as message", run: () => void start({ literal: true }) });
                return;
            }
            if (code === "worktree_failed") {
                // Sent again, it goes to the folder itself.
                say((e as Error).message || "Couldn't make the worktree", "error", { label: `Work in ${folderName ?? "the folder"} instead`, run: () => draft.set((x) => ({ ...x, direct: cwd })) });
                return;
            }
            const problem = startProblem(code, { model: chosenModel ? shortModel(chosenModel) : undefined, effort: effortOf(d.effort)?.label.toLowerCase(), machine: machine.name });
            say(problem ?? ((e as Error).message || "Couldn't start"), "error");
        }
    };

    return (
        <Screen>
            <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
                <NavBar
                    close
                    big
                    title="New session"
                    right={
                        // The same task to several models (app/compare.tsx), as the desktop's Compare models.
                        all.length ? (
                            <Round accessibilityLabel="Compare models" onPress={() => router.push({ pathname: "/compare" as never, params: { text } })}>
                                <Columns2 size={22} color={p.fg} strokeWidth={2} />
                            </Round>
                        ) : null
                    }
                />
                {!all.length ? (
                    // Nothing to start a session on yet: say so, and the way to add one.
                    <View style={{ flex: 1, alignItems: "center", gap: 6, paddingTop: 72, paddingHorizontal: 44 }}>
                        <Laptop size={22} color={p.fg3} strokeWidth={2} />
                        <T weight="600" style={{ fontSize: 17, lineHeight: 22, marginTop: 8, textAlign: "center" }}>
                            Add a Mac to start a session
                        </T>
                        <Button kind="ink" label="Add a Mac" onPress={() => router.push("/add")} style={{ marginTop: 14 }} />
                    </View>
                ) : (
                    <>
                        {/* The middle of an empty conversation, as the desktop's new session is. */}
                        <Tap accessible={false} onPress={() => input.current?.blur()} style={{ flex: 1, alignItems: "center", justifyContent: "center", paddingHorizontal: 32 }}>
                            <T weight="600" accessibilityRole="header" style={{ fontSize: 24, lineHeight: 30, letterSpacing: -0.5, textAlign: "center" }}>
                                What should we work on?
                            </T>
                        </Tap>
                        <View style={{ paddingHorizontal: 10, paddingTop: 2, paddingBottom: insets.bottom + 6, gap: 8 }} onLayout={(e) => setBar(e.nativeEvent.layout.height)}>
                            {away && machine ? (
                                <T v="sub" tone="warn" numberOfLines={2} style={{ marginHorizontal: 10 }}>
                                    {machine.name}: {away}
                                </T>
                            ) : null}
                            {/* Where it runs: the machine and the folder, each a tap from its picker. */}
                            <ScrollView horizontal showsHorizontalScrollIndicator={false} keyboardShouldPersistTaps="handled" contentContainerStyle={{ gap: 8, paddingHorizontal: 2 }}>
                                <Pick
                                    label={machine?.name ?? "Machine"}
                                    a11y={`Machine: ${machine?.name ?? "none"}`}
                                    icon={machine?.kind === "server" ? Server : Laptop}
                                    dot={machine ? phaseColor(p, phase) : undefined}
                                    onPress={() => chooseMachine(all.map((e) => e.machine), d.machineId)}
                                />
                                <Pick
                                    label={folderName ?? (d.projects || phase !== "open" ? "Choose a folder" : "Folders…")}
                                    a11y={`Folder: ${folderName ?? "none"}`}
                                    icon={Folder}
                                    own={ownHere}
                                    disabled={!machine}
                                    onPress={() => router.push("/folder")}
                                />
                            </ScrollView>
                            <Glass radius={radius.float}>
                                <TextInput
                                    ref={input}
                                    value={text}
                                    onChangeText={setText}
                                    multiline
                                    placeholder={d.cwd ? "Describe a task or ask a question" : "Choose a project folder to start"}
                                    placeholderTextColor={p.fg3}
                                    accessibilityLabel="What should it work on?"
                                    style={{ color: p.fg, fontSize: 16, lineHeight: 22, maxHeight: 132, minHeight: 58, paddingHorizontal: 16, paddingTop: 14, paddingBottom: 6 }}
                                />
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 8, paddingBottom: 8 }}>
                                    <ModelButton
                                        label={chosenModel ? shortModel(chosenModel) : "Model"}
                                        provider={chosenModel?.provider}
                                        effort={takesEffort(chosenModel) ? effortOf(d.effort) : undefined}
                                        onPress={() => router.push({ pathname: "/model", params: { draft: "1" } })}
                                    />
                                    <ModeChip mode={chosenMode} onPress={() => router.push({ pathname: "/pick", params: { kind: "mode", draft: "1" } })} />
                                    {pill ? (
                                        <T v="meta" weight="500" tone={pill.tone} numberOfLines={1} accessibilityRole="text" accessibilityLabel={pill.label} style={{ flexShrink: 1, paddingLeft: 2, fontVariant: ["tabular-nums"] }}>
                                            {pill.text}
                                        </T>
                                    ) : null}
                                    <View style={{ flex: 1 }} />
                                    <SendButton kind="send" on={can} busy={starting} label="Start session" onPress={() => void start()} />
                                </View>
                            </Glass>
                        </View>
                    </>
                )}
            </KeyboardAvoidingView>
        </Screen>
    );
}

/** Which machine it runs on: iOS's own sheet of them, and adding one. */
function chooseMachine(list: Machine[], current?: string) {
    const names = list.map((m) => (m.id === current ? `${m.name} ✓` : m.name));
    const chose = (i: number) => {
        if (i < list.length) {
            void Haptics.selectionAsync().catch(() => undefined);
            pickMachine(list[i]!.id);
        } else if (i === list.length) router.push("/add");
    };
    if (Platform.OS === "ios") ActionSheetIOS.showActionSheetWithOptions({ title: "Run it on", options: [...names, "Add a Mac", "Cancel"], cancelButtonIndex: names.length + 1 }, chose);
    else Alert.alert("Run it on", undefined, [...[...names, "Add a Mac"].map((text, i) => ({ text, onPress: () => chose(i) })), { text: "Cancel", style: "cancel" as const }]);
}

/** One of where it runs, above the message box: what's chosen, a tap from changing it. */
function Pick({ label, a11y, icon: Icon, dot, own, disabled, onPress }: { label: string; a11y: string; icon: typeof Folder; dot?: string; /** In a worktree of its own: a branch mark after the name. */ own?: boolean; disabled?: boolean; onPress: () => void }) {
    const p = usePalette();
    return (
        <Tap accessibilityRole="button" accessibilityLabel={own ? `${a11y}, own worktree` : a11y} disabled={disabled} onPress={onPress} style={{ height: 36, paddingLeft: 12, paddingRight: 10, borderRadius: 18, flexDirection: "row", alignItems: "center", gap: 6, opacity: disabled ? 0.5 : 1 }}>
            <GlassFill radius={18} interactive />
            <Icon size={15} color={p.fg2} strokeWidth={2} />
            <T weight="500" numberOfLines={1} style={{ fontSize: 14.5, lineHeight: 19, maxWidth: 180 }}>
                {label}
            </T>
            {dot ? <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: dot }} /> : null}
            {own ? <GitBranch size={13} color={p.fg3} strokeWidth={2} /> : null}
            <ChevronDown size={14} color={p.fg3} strokeWidth={2} />
        </Tap>
    );
}

function findModel(list: ProviderModels[] | undefined, ref?: string): ModelSummary | undefined {
    if (!list || !ref) return undefined;
    for (const g of list) for (const m of g.models) if (m.ref === ref) return m;
    return undefined;
}
