// Compare models: one task to two to four models at once, each in a new worktree of the folder's repository, as the
// desktop's Compare models does (gui/src/components/RunSheet.tsx). Reached from a new session, with the machine,
// folder and mode chosen there and what was typed. Pick the models, then Start; what the machine says comes in
// place: paid models to confirm, a project to trust, then each model's result, started (open it) or why not.

import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, ScrollView, View } from "react-native";
import { TextInput } from "../ui/Input";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { KeyboardAvoidingView } from "react-native-keyboard-controller";
import * as Haptics from "expo-haptics";
import type { ModelSummary, RunResult } from "@shared/protocol";
import { basename, tildify } from "../../../gui/src/lib/format";
import { keyOf, machines, models, say, settings } from "../state/app";
import { draft } from "../state/draft";
import type { Machine } from "../state/machine";
import { RpcError } from "../state/machine";
import { readJson } from "../state/persist";
import { useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { sessionHref } from "../sessions/SessionRow";
import { shortModel } from "../composer/models";
import { Note, PaneTop } from "../panes/chrome";
import { Button } from "../ui/Button";
import { Glass } from "../ui/Glass";
import { ProviderIcon } from "../ui/ProviderIcon";
import { Screen } from "../ui/Screen";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { markShown } from "../ui/perf";
import { useToastFloor } from "../ui/Toast";
import { Check, CircleCheck, CircleX } from "../ui/icons";

const MIN = 2;
const MAX = 4;
const COMPARE_ON = "Each model gets a new worktree. Uncommitted changes aren't carried over.";

type Phase =
    | { kind: "pick" }
    | { kind: "starting" }
    | { kind: "confirm"; message: string }
    | { kind: "trust"; folder: string; message: string; project: boolean }
    | { kind: "error"; message: string }
    | { kind: "unknown"; message: string }
    | { kind: "done"; results: RunResult[] };

export default function CompareScreen() {
    const { text: given } = useLocalSearchParams<{ text?: string }>();
    const d = useStore(draft);
    const machine = useStore(machines, (all) => all.find((m) => m.machine.id === d.machineId)?.machine);
    useEffect(() => markShown("compare"), []);
    if (!machine || !d.cwd)
        return (
            <Screen>
                <PaneTop title="Compare models" />
                <Note style={{ flex: 1 }} title={machine ? "Choose a folder first." : "Choose a machine first."} />
            </Screen>
        );
    return <CompareOn machine={machine} cwd={d.cwd} given={given ?? ""} />;
}

function CompareOn({ machine, cwd, given }: { machine: Machine; cwd: string; given: string }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const phase = usePhase(machine);
    const d = useStore(draft);
    const list = useStore(models, (m) => m[machine.id]);
    const def = useStore(settings, (s) => s[machine.id]);
    const [text, setText] = useState(given);
    const [picks, setPicks] = useState<string[]>(() => {
        const first = d.model?.ref ?? def?.model;
        return first ? [first] : [];
    });
    const [run, setRun] = useState<Phase>({ kind: "pick" });
    const [confirmPaid, setConfirmPaid] = useState(false);
    const [bar, setBar] = useState(0);
    useToastFloor(bar);

    useEffect(
        () =>
            machine.onOpen(() => {
                machine
                    .call("models.list", {})
                    .then((r) => models.set((m) => ({ ...m, [machine.id]: r })))
                    .catch(() => undefined);
            }),
        [machine],
    );

    const project = d.projects?.find((x) => x.path === cwd);
    const folder = project?.name ?? basename(cwd);
    const mode = d.mode ?? def?.defaultMode ?? "default";
    // As the desktop says why it can't (gui/src/components/Home.tsx).
    const why = phase !== "open" ? (machine.status.get().problem?.message ?? `${machine.name} isn't connected.`) : project && !project.git ? "Comparing models needs a Git repository." : undefined;

    const favorites = useMemo(() => readJson<string[]>("model-favorites", []), []);
    const groups = useMemo(
        () =>
            (list ?? [])
                .filter((g) => (g.status === "ok" || g.status === "cached") && g.models.some((m) => !m.deprecated))
                .map((g) => ({ key: g.provider, name: g.providerName, models: g.models.filter((m) => !m.deprecated) })),
        [list],
    );
    const sections = useMemo(() => {
        const all = groups.flatMap((g) => g.models);
        const starred = all.filter((m) => favorites.includes(m.ref));
        return [...(starred.length ? [{ key: "favorites", name: "Favorites", models: starred, mixed: true }] : []), ...groups.map((g) => ({ ...g, mixed: false }))];
    }, [groups, favorites]);
    const nameOf = (ref: string) => groups.flatMap((g) => g.models).find((m) => m.ref === ref);

    const toggle = (m: ModelSummary) => {
        void Haptics.selectionAsync().catch(() => undefined);
        if (picks.includes(m.ref)) return setPicks(picks.filter((r) => r !== m.ref));
        if (picks.length >= MAX) return say(`Up to ${MAX} models at once`);
        setPicks([...picks, m.ref]);
    };

    const attempt = async (paid = confirmPaid) => {
        setRun({ kind: "starting" });
        try {
            const r = await machine.call("runs.start", { path: cwd, models: picks, text: text.trim(), mode, ...(paid ? { confirmPaid: true } : {}) }, 120_000);
            setRun({ kind: "done", results: r.results });
        } catch (e) {
            const message = (e as Error).message;
            if (e instanceof RpcError && (e.code === "disconnected" || e.code === "timeout"))
                return setRun({ kind: "unknown", message: "Lost connection — some sessions may already be running; check the list before resending" });
            if (e instanceof RpcError && e.code === "confirm_paid") return setRun({ kind: "confirm", message });
            if (e instanceof RpcError && (e.code === "needs_trust" || e.code === "needs_project_trust"))
                return setRun({ kind: "trust", folder: e.folder ?? cwd, message, project: e.code === "needs_project_trust" });
            setRun({ kind: "error", message });
        }
    };
    const decide = async (folder: string, trust: boolean) => {
        setRun({ kind: "starting" });
        try {
            await machine.call("projects.trust", { path: folder, trust });
        } catch (e) {
            return setRun({ kind: "error", message: (e as Error).message });
        }
        await attempt();
    };

    const can = !why && picks.length >= MIN && picks.length <= MAX && !!text.trim();

    // ---------------------------------------------------------------------
    // After Start: what the machine says.

    if (run.kind !== "pick") {
        const title =
            run.kind === "confirm"
                ? "Start paid models?"
                : run.kind === "trust"
                  ? "Trust this project first?"
                  : run.kind === "done"
                    ? `Sent to ${run.results.filter((r) => r.ok).length} of ${run.results.length} models`
                    : run.kind === "error"
                      ? "The run didn't start"
                      : run.kind === "unknown"
                        ? "Run outcome unknown"
                        : `Starting ${picks.length} models…`;
        const back = () => setRun({ kind: "pick" });
        return (
            <Screen>
                <PaneTop title="Compare models" sub={`${folder} · ${machine.name}`} />
                <ScrollView contentContainerStyle={{ paddingHorizontal: 20, paddingTop: 12, paddingBottom: insets.bottom + 24, gap: 16 }}>
                    <T accessibilityRole="header" style={{ fontSize: 24, lineHeight: 29, fontWeight: "700", letterSpacing: -0.5, color: p.fg }}>
                        {title}
                    </T>
                    <T v="sub" tone="fg3" numberOfLines={3}>
                        “{text.replace(/\s+/g, " ").trim().slice(0, 140)}”
                    </T>
                    {run.kind === "starting" ? (
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 10, paddingVertical: 8 }}>
                            <ActivityIndicator color={p.fg3} />
                            <T v="sub" tone="fg3">
                                Creating a worktree for each model…
                            </T>
                        </View>
                    ) : run.kind === "confirm" ? (
                        <>
                            <T v="sub" tone="fg2">
                                {run.message}
                            </T>
                            <View style={{ gap: 10 }}>
                                <Button
                                    kind="ink"
                                    size="lg"
                                    label={`Start ${picks.length} models`}
                                    onPress={() => {
                                        setConfirmPaid(true);
                                        void attempt(true);
                                    }}
                                />
                                <Button size="lg" label="Cancel" onPress={back} />
                            </View>
                        </>
                    ) : run.kind === "trust" ? (
                        <>
                            <T v="sub" tone="fg2">
                                {run.message}
                            </T>
                            <T v="meta" tone="fg3">
                                Nothing has been created yet.
                            </T>
                            <View style={{ gap: 10 }}>
                                <Button kind="ink" size="lg" label={`Trust ${basename(run.folder)} and start`} onPress={() => void decide(run.folder, true)} />
                                {run.project ? <Button size="lg" label="Open without its configuration" onPress={() => void decide(run.folder, false)} /> : null}
                                <Button size="lg" kind="quiet" label="Cancel" onPress={back} />
                            </View>
                        </>
                    ) : run.kind === "error" || run.kind === "unknown" ? (
                        <>
                            <T v="sub" tone="fg2" selectable>
                                {run.message}
                            </T>
                            <Button size="lg" label="Close" onPress={run.kind === "error" ? back : () => router.dismissAll()} />
                        </>
                    ) : run.kind === "done" ? (
                        <>
                            <Glass radius={22} edge style={{ backgroundColor: p.card, paddingVertical: 4 }}>
                                {run.results.map((r, i) => (
                                    <View
                                        key={r.model}
                                        style={{
                                            flexDirection: "row",
                                            alignItems: "center",
                                            gap: 12,
                                            paddingHorizontal: 16,
                                            paddingVertical: 12,
                                            borderTopWidth: i ? hairline : 0,
                                            borderTopColor: p.line,
                                        }}
                                    >
                                        {r.ok ? <CircleCheck size={19} color={p.ok} strokeWidth={2} /> : <CircleX size={19} color={p.danger} strokeWidth={2} />}
                                        <View style={{ flex: 1, gap: 2 }}>
                                            <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                                                <ProviderIcon id={r.model.split(":")[0]!} size={15} />
                                                <T v="row" weight="500" numberOfLines={1} style={{ flexShrink: 1 }}>
                                                    {r.modelName}
                                                </T>
                                            </View>
                                            {r.branch ? (
                                                <T v="meta" tone="fg3" mono numberOfLines={1}>
                                                    {r.branch} · {tildify(r.path!, machine.hello?.homeDir)}
                                                </T>
                                            ) : null}
                                            {!r.ok ? (
                                                <T v="meta" tone="danger">
                                                    {r.error}
                                                </T>
                                            ) : null}
                                        </View>
                                        {r.ok ? <Button label="Open" onPress={() => router.push(sessionHref(keyOf(machine.id, r.sessionId)))} /> : null}
                                    </View>
                                ))}
                            </Glass>
                            <T v="meta" tone="fg3">
                                Each worktree starts from {folder}'s last commit, without its uncommitted changes.
                            </T>
                            <Button kind="ink" size="lg" label="Done" onPress={() => router.dismissAll()} />
                        </>
                    ) : null}
                </ScrollView>
            </Screen>
        );
    }

    // ---------------------------------------------------------------------
    // Choosing the models.

    return (
        <Screen>
            <KeyboardAvoidingView behavior="padding" keyboardVerticalOffset={-insets.bottom + 6} style={{ flex: 1 }}>
                <PaneTop title="Compare models" sub={`${folder} · ${machine.name}`} />
                <ScrollView keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag" contentContainerStyle={{ paddingBottom: 16 }}>
                    <View style={{ paddingHorizontal: 12, paddingTop: 4, gap: 10 }}>
                        <Glass radius={24} style={{ paddingTop: 4 }}>
                            <TextInput
                                value={text}
                                onChangeText={setText}
                                multiline
                                placeholder="Describe a task for each model"
                                placeholderTextColor={p.fg3}
                                accessibilityLabel="What should they do?"
                                keyboardAppearance={p.scheme}
                                style={{ color: p.fg, fontSize: 17, lineHeight: 23, maxHeight: 150, minHeight: 64, paddingHorizontal: 18, paddingTop: 12, paddingBottom: 12 }}
                            />
                        </Glass>
                        <T v="meta" tone={why ? "warn" : "fg3"} style={{ paddingHorizontal: 8 }}>
                            {why ?? COMPARE_ON}
                        </T>
                    </View>
                    {!list ? (
                        phase === "open" ? (
                            <ActivityIndicator color={p.fg3} style={{ padding: 30 }} />
                        ) : null
                    ) : !sections.length ? (
                        <T v="sub" tone="fg3" style={{ paddingHorizontal: 22, paddingVertical: 18 }}>
                            No models on this machine right now.
                        </T>
                    ) : (
                        sections.map((sec) => (
                            <View key={sec.key} style={{ paddingTop: 14 }}>
                                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 22, paddingBottom: 4 }}>
                                    {sec.mixed ? null : <ProviderIcon id={sec.key} name={sec.name} size={14} />}
                                    <T v="meta" tone="fg3" weight="600">
                                        {sec.name}
                                    </T>
                                </View>
                                {sec.models.map((m) => {
                                    const on = picks.includes(m.ref);
                                    return (
                                        <Tap
                                            key={`${sec.key}:${m.ref}`}
                                            feedback="fill"
                                            accessibilityRole="checkbox"
                                            accessibilityState={{ checked: on }}
                                            accessibilityLabel={shortModel(m)}
                                            onPress={() => toggle(m)}
                                            style={{ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 50, paddingHorizontal: 22 }}
                                        >
                                            <View
                                                style={{
                                                    width: 22,
                                                    height: 22,
                                                    borderRadius: 11,
                                                    alignItems: "center",
                                                    justifyContent: "center",
                                                    backgroundColor: on ? p.ink : "transparent",
                                                    borderWidth: on ? 0 : 1.5,
                                                    borderColor: p.fg4,
                                                }}
                                            >
                                                {on ? <Check size={14} color={p.inkFg} strokeWidth={3} /> : null}
                                            </View>
                                            {sec.mixed ? <ProviderIcon id={m.provider} size={16} /> : null}
                                            <T v="row" numberOfLines={1} style={{ flexShrink: 1 }}>
                                                {shortModel(m)}
                                            </T>
                                        </Tap>
                                    );
                                })}
                            </View>
                        ))
                    )}
                </ScrollView>
                <View
                    onLayout={(e) => setBar(e.nativeEvent.layout.height)}
                    style={{ paddingHorizontal: 16, paddingTop: 10, paddingBottom: insets.bottom + 6, gap: 8, borderTopWidth: hairline, borderTopColor: p.line, backgroundColor: p.base }}
                >
                    {picks.length ? (
                        <T v="meta" tone="fg3" numberOfLines={1} style={{ textAlign: "center" }}>
                            {picks.map((r) => (nameOf(r) ? shortModel(nameOf(r)) : r.split(":").pop())).join(", ")}
                        </T>
                    ) : null}
                    <Button kind="ink" size="lg" disabled={!can} label={picks.length >= MIN ? `Start ${picks.length} models` : `Pick ${MIN} to ${MAX} models`} onPress={() => void attempt()} />
                </View>
            </KeyboardAvoidingView>
        </Screen>
    );
}
