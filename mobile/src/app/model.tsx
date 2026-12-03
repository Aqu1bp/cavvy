// The model sheet, as the desktop's picker (gui/src/components/ModelPicker.tsx): search across every provider at the
// top, then the Favorites or one provider's models (the one in use first), and at the bottom, under the thumb, how hard
// the model in use thinks, as a slider (with fast mode's bolt, where the model has it). Picking a model leaves the
// sheet open, its effort next to set; × closes it.

import { useEffect, useMemo, useRef, useState } from "react";
import { ActivityIndicator, ScrollView, View } from "react-native";
import { TextInput } from "../ui/Input";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useLocalSearchParams } from "expo-router";
import * as Haptics from "expo-haptics";
import type { EffortLevel, ModelSummary, ProviderModels } from "@shared/protocol";
import { effortLevels, effortOf, takesEffort } from "../../../gui/src/lib/effort";
import { machines, models, openSession, say, settings } from "../state/app";
import type { MachineStatus } from "../state/machine";
import { draft } from "../state/draft";
import { readJson, writeJson } from "../state/persist";
import { Store, useStore } from "../state/store";
import { SheetHeader } from "../ui/Sheet";
import { shortModel } from "../composer/models";
import { EffortSlider } from "../composer/EffortSlider";
import { ProviderIcon } from "../ui/ProviderIcon";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { markShown } from "../ui/perf";
import { Check, Search, Star, X, Zap } from "../ui/icons";

export default function ModelSheet() {
    const { key: raw, draft: forDraft } = useLocalSearchParams<{
        key?: string;
        draft?: string;
    }>();
    return forDraft ? <DraftModels /> : <SessionModels sessionKey={decodeURIComponent(raw ?? "")} />;
}

/** The models starred, on this phone: the Favorites tab. */
const favorites = new Store<string[]>(readJson<string[]>("model-favorites", []));
favorites.subscribe(() => writeJson("model-favorites", favorites.get()));
const toggleFavorite = (ref: string) => favorites.set((f) => (f.includes(ref) ? f.filter((r) => r !== ref) : [...f, ref]));

/** For a new session: the machine's models (none picked: its default), and the effort it starts with. */
function DraftModels() {
    const d = useStore(draft);
    const list = useStore(models, (m) => (d.machineId ? m[d.machineId] : undefined));
    const def = useStore(settings, (s) => (d.machineId ? s[d.machineId]?.model : undefined));
    useEffect(() => markShown("model sheet"), []);
    const machine = useStore(machines, (all) => all.find((m) => m.machine.id === d.machineId)?.machine);
    const phase = useStore(machine?.status ?? IDLE, (st) => st.phase);
    const currentRef = d.model?.ref ?? def;
    // Nothing to list: no machine, or one that isn't connected (a list it gave before still shows).
    const unavailable = list ? undefined : !machine ? "No machine to choose from." : phase !== "open" ? `${machine.name} isn't connected.` : undefined;
    const current = d.model ?? list?.flatMap((g) => g.models).find((m) => m.ref === currentRef);
    return (
        <Picker
            list={list}
            unavailable={unavailable}
            current={current}
            currentRef={currentRef}
            effort={d.effort}
            onEffort={(effort) => draft.set((x) => ({ ...x, effort }))}
            onPick={(m) => draft.set((x) => ({ ...x, model: m, effort: takes(m, x.effort) ? x.effort : undefined }))}
        />
    );
}

function SessionModels({ sessionKey: key }: { sessionKey: string }) {
    const s = openSession(key);
    const view = useStore(s!.store, (x) => x.view);
    const cached = useStore(models, (m) => (s ? m[s.machine.id] : undefined));
    const [list, setList] = useState<ProviderModels[] | undefined>(cached);
    const phase = useStore(s?.machine.status ?? IDLE, (st) => st.phase);
    // What was picked shows at once; the machine's answer confirms it, or puts back what it was.
    const [effort, setEffort] = useState<EffortLevel | undefined>();
    const [picked, setPicked] = useState<ModelSummary | undefined>();
    useEffect(() => markShown("model sheet"), []);
    useEffect(() => {
        if (!s) return;
        s.machine
            .call("models.list", {})
            .then((r) => {
                setList(r);
                models.set((all) => ({ ...all, [s.machine.id]: r }));
            })
            .catch((e: Error) => say(e.message, "error"));
    }, [s]);
    if (!s || !view) return null;
    // Until the machine says it changed, the model just picked (and its own effort, not the last model's).
    const current = picked && picked.ref !== view.state.model?.ref ? picked : view.state.model;
    const waiting = current !== view.state.model;
    return (
        <Picker
            list={list}
            unavailable={phase !== "open" ? `${s.machine.name} isn't connected.` : undefined}
            current={current}
            currentRef={current?.ref}
            // Through a model change, the level stays as it is where the new model takes it (the machine keeps it then).
            effort={effort ?? (waiting && !takes(current, view.state.effort) ? undefined : view.state.effort)}
            onEffort={(e) => {
                setEffort(e);
                s.machine.call("session.setEffort", { id: s.id, effort: e }).catch((x: Error) => (say(x.message, "error"), setEffort(undefined)));
            }}
            fast={
                current?.supportsFastMode
                    ? {
                          on: !!view.state.fastMode,
                          busy: view.state.busy,
                          toggle: () =>
                              void s.machine
                                  .call("session.setFastMode", {
                                      id: s.id,
                                      enabled: !view.state.fastMode,
                                  })
                                  .catch((x: Error) => say(x.message, "error")),
                      }
                    : undefined
            }
            onPick={(m) => {
                setPicked(m);
                setEffort((e) => (takes(m, e) ? e : undefined));
                void s.machine.call("session.setModel", { id: s.id, ref: m.ref }).catch((e: Error) => (say(e.message, "error"), setPicked(undefined)));
            }}
        />
    );
}

const FAVORITES = "favorites";
const IDLE = new Store<MachineStatus>({ phase: "off", attempt: 0 });

/** Whether the model takes that level of effort. */
const takes = (m: ModelSummary | undefined, e: EffortLevel | undefined) => !!e && takesEffort(m) && effortLevels(m).some((l) => l.id === e);

function Picker(props: {
    list: ProviderModels[] | undefined;
    /** Why there's no list (rather than one on its way). */
    unavailable?: string;
    current: ModelSummary | undefined;
    currentRef: string | undefined;
    effort: EffortLevel | undefined;
    onEffort: (e: EffortLevel) => void;
    fast?: { on: boolean; busy: boolean; toggle: () => void };
    onPick: (m: ModelSummary) => void;
}) {
    const { list, current, currentRef } = props;
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const favs = useStore(favorites);
    const groups = useMemo(
        () => (list ?? []).filter((g) => (g.status === "ok" || g.status === "cached") && g.models.some((m) => !m.deprecated)).map((g) => ({ ...g, models: g.models.filter((m) => !m.deprecated) })),
        [list],
    );
    const all = useMemo(() => groups.flatMap((g) => g.models), [groups]);
    const home = groups.find((g) => g.models.some((m) => m.ref === currentRef))?.provider ?? groups[0]?.provider;
    const [tab, setTab] = useState<string | undefined>();
    const shown = tab === FAVORITES || groups.some((g) => g.provider === tab) ? tab : home;
    const [query, setQuery] = useState("");
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    const scroller = useRef<React.ComponentRef<typeof ScrollView>>(null);
    const q = query.trim().toLowerCase();
    const providerName = (id: string) => groups.find((g) => g.provider === id)?.providerName ?? id;

    const pick = (m: ModelSummary) => {
        void Haptics.selectionAsync().catch(() => undefined);
        props.onPick(m);
    };
    const row = (m: ModelSummary, mixed: boolean) => {
        const on = currentRef === m.ref;
        const starred = favs.includes(m.ref);
        return (
            <View key={m.ref} style={{ flexDirection: "row", alignItems: "center", paddingRight: 8 }}>
                <Tap
                    feedback="fill"
                    accessibilityRole="button"
                    accessibilityLabel={mixed ? `${shortModel(m)}, ${providerName(m.provider)}` : shortModel(m)}
                    accessibilityState={{ selected: on }}
                    onPress={() => pick(m)}
                    style={{
                        flex: 1,
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 10,
                        minHeight: 50,
                        paddingLeft: 14,
                    }}
                >
                    <View style={{ width: 20, alignItems: "center" }}>{on ? <Check size={17} color={p.fg} strokeWidth={2.5} /> : null}</View>
                    {mixed ? <ProviderIcon id={m.provider} name={providerName(m.provider)} size={17} /> : null}
                    <T v="row" numberOfLines={1} style={{ flexShrink: 1 }}>
                        {shortModel(m)}
                    </T>
                </Tap>
                <Tap
                    accessibilityRole="button"
                    accessibilityLabel={starred ? "Remove from Favorites" : "Add to Favorites"}
                    onPress={() => toggleFavorite(m.ref)}
                    style={{
                        width: 44,
                        height: 44,
                        alignItems: "center",
                        justifyContent: "center",
                    }}
                >
                    <Star size={17} color={starred ? p.warn : p.fg4} fill={starred ? p.warn : "transparent"} strokeWidth={2} />
                </Tap>
            </View>
        );
    };

    let body: React.ReactNode;
    const note = (text: string) => (
        <T v="sub" tone="fg3" style={{ paddingHorizontal: 22, paddingVertical: 18 }}>
            {text}
        </T>
    );
    if (!list && props.unavailable) body = note(props.unavailable);
    else if (!list) body = <ActivityIndicator color={p.fg3} style={{ padding: 30 }} />;
    else if (!groups.length) body = note("No models on this machine right now.");
    else if (q) {
        const words = q.split(/\s+/);
        const found = all.filter((m) => words.every((w) => `${shortModel(m)} ${m.name} ${m.id} ${providerName(m.provider)}`.toLowerCase().includes(w)));
        body = found.length ? found.map((m) => row(m, true)) : note("No models match.");
    } else if (shown === FAVORITES) {
        const starred = all.filter((m) => favs.includes(m.ref));
        body = starred.length ? starred.map((m) => row(m, true)) : note("Star a model to keep it here.");
    } else body = (groups.find((g) => g.provider === shown)?.models ?? []).map((m) => row(m, false));

    const tabs = (
        <View collapsable={false} style={{ height: 36 }}>
            <ScrollView
                horizontal
                showsHorizontalScrollIndicator={false}
                keyboardShouldPersistTaps="handled"
                contentContainerStyle={{
                    paddingHorizontal: 12,
                    gap: 2,
                    alignItems: "center",
                }}
            >
                {[{ id: FAVORITES, label: "Favorites" }, ...groups.map((g) => ({ id: g.provider, label: g.providerName }))].map((t) => {
                    const on = !q && t.id === shown;
                    return (
                        <Tap
                            key={t.id}
                            accessibilityRole="tab"
                            accessibilityLabel={t.label}
                            accessibilityState={{ selected: on }}
                            onPress={() => {
                                setTab(t.id);
                                if (q) {
                                    input.current?.clear();
                                    setQuery("");
                                }
                                scroller.current?.scrollTo({ y: 0, animated: false });
                            }}
                            style={{
                                height: 36,
                                paddingHorizontal: 12,
                                borderRadius: 18,
                                flexDirection: "row",
                                alignItems: "center",
                                gap: 7,
                                backgroundColor: on ? p.sheet2 : "transparent",
                            }}
                        >
                            {t.id === FAVORITES ? <Star size={15} color={on ? p.fg : p.fg3} strokeWidth={2} /> : <ProviderIcon id={t.id} name={t.label} size={15} />}
                            <T v="meta" weight={on ? "600" : "500"} tone={on ? "fg" : "fg3"} numberOfLines={1}>
                                {t.label}
                            </T>
                        </Tap>
                    );
                })}
            </ScrollView>
        </View>
    );

    const levels = takesEffort(current) ? effortLevels(current) : [];
    const footer =
        levels.length || props.fast ? (
            <View
                style={{
                    position: "absolute",
                    left: 0,
                    right: 0,
                    bottom: 0,
                    borderTopWidth: hairline,
                    borderTopColor: p.line,
                    paddingHorizontal: 18,
                    paddingTop: 12,
                    paddingBottom: insets.bottom + 10,
                    gap: 10,
                    backgroundColor: p.sheet,
                }}
            >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                    {current ? <ProviderIcon id={current.provider} name={providerName(current.provider)} size={16} /> : null}
                    <T v="sub" weight="600" numberOfLines={1} style={{ flexShrink: 1 }}>
                        {shortModel(current)}
                    </T>
                    {levels.length ? (
                        <T v="sub" tone="fg3" style={{ flex: 1 }} numberOfLines={1}>
                            {effortOf(props.effort)?.label ?? "Default effort"}
                        </T>
                    ) : (
                        <View style={{ flex: 1 }} />
                    )}
                    {props.fast ? (
                        <Tap
                            accessibilityRole="switch"
                            accessibilityLabel="Fast mode"
                            accessibilityState={{
                                checked: props.fast.on,
                                disabled: props.fast.busy,
                            }}
                            disabled={props.fast.busy}
                            onPress={props.fast.toggle}
                            style={{
                                width: 36,
                                height: 36,
                                borderRadius: 18,
                                alignItems: "center",
                                justifyContent: "center",
                                backgroundColor: props.fast.on ? p.ink : p.sheet2,
                                opacity: props.fast.busy ? 0.5 : 1,
                            }}
                        >
                            <Zap size={16} color={props.fast.on ? p.inkFg : p.fg2} fill={props.fast.on ? p.inkFg : "transparent"} strokeWidth={2} />
                        </Tap>
                    ) : null}
                </View>
                {levels.length ? <EffortSlider levels={levels} value={props.effort} onChange={props.onEffort} /> : null}
            </View>
        ) : null;

    return (
        // The list is the screen's own scroller, as in every sheet (a formSheet lays out a scroller nested in a view from
        // the sheet's top); the effort bar is laid over its end.
        <>
            <ScrollView
                ref={scroller}
                style={{ backgroundColor: p.sheet }}
                stickyHeaderIndices={[0]}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
                contentContainerStyle={{
                    // Under the effort bar, laid over the list's end: room to scroll the last model above it.
                    paddingBottom: footer ? insets.bottom + (levels.length ? 120 : 70) : insets.bottom + 12,
                }}
            >
                <View collapsable={false} style={{ backgroundColor: p.sheet, paddingBottom: 6 }}>
                    <SheetHeader title="Model" />
                    <View
                        style={{
                            marginHorizontal: 16,
                            marginBottom: 10,
                            height: 42,
                            borderRadius: 21,
                            flexDirection: "row",
                            alignItems: "center",
                            gap: 8,
                            paddingLeft: 14,
                            paddingRight: 6,
                            backgroundColor: p.sheet2,
                            borderWidth: hairline,
                            borderColor: p.ctlStroke,
                        }}
                    >
                        <Search size={17} color={p.fg3} strokeWidth={2} />
                        <TextInput
                            ref={input}
                            onChangeText={(t) => {
                                setQuery(t);
                                scroller.current?.scrollTo({ y: 0, animated: false });
                            }}
                            placeholder="Search models"
                            placeholderTextColor={p.fg4}
                            autoCorrect={false}
                            autoCapitalize="none"
                            returnKeyType="search"
                            style={{ flex: 1, color: p.fg, fontSize: 16, height: 42 }}
                        />
                        {query ? (
                            <Tap
                                accessibilityRole="button"
                                accessibilityLabel="Clear search"
                                onPress={() => {
                                    input.current?.clear();
                                    setQuery("");
                                }}
                                style={{
                                    width: 32,
                                    height: 32,
                                    alignItems: "center",
                                    justifyContent: "center",
                                }}
                            >
                                <X size={16} color={p.fg3} strokeWidth={2.2} />
                            </Tap>
                        ) : null}
                    </View>
                    {tabs}
                </View>
                {body}
            </ScrollView>
            {footer}
        </>
    );
}
