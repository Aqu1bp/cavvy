// The model sheet: search across every provider at the top, then the Favorites and each provider's models under its
// name (the provider of the one in use first), the one in use filled and ticked, a star on each. At the bottom, under
// the thumb, how hard the model in use thinks, a stop per level (with fast mode's bolt, where the model has it).
// Picking a model leaves the sheet open, its effort next to set; × closes it.

import { useEffect, useMemo, useRef, useState } from "react";
import { ScrollView, View } from "react-native";
import { Loading } from "../ui/Loading";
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
import { hairline, radius, usePalette } from "../ui/theme";
import { markShown } from "../ui/perf";
import { Check, Search, Star, X, Zap } from "../ui/icons";
import type { Machine } from "../state/machine";
import { usePlanLimits } from "../settings/limits";
import { useProviders } from "../settings/data";
import { useNow } from "../ui/useNow";
import { accountBadge, accountFor, limitModel, meterFor, modelStop } from "../composer/limit-words";
import type { Meter } from "../../../gui/src/lib/limits";

/** Each provider's plan on the machine, as the sheet marks it: its account's meter, and the model its CLI served. */
interface Plans {
    meter: (provider: string) => Meter | undefined;
    account: (provider: string) => string;
    served?: (m: ModelSummary) => string | undefined;
}

function usePlans(m: Machine | undefined, own?: Record<string, string>, served?: (m: ModelSummary) => string | undefined): Plans {
    const limits = usePlanLimits(m);
    const providers = useProviders(m).data;
    const now = useNow(60_000);
    const account = (provider: string) => accountFor(provider, providers, own);
    return { meter: (provider) => meterFor(limits, provider, account(provider), now), account, served };
}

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
    const plans = usePlans(machine);
    return (
        <Picker
            plans={plans}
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
    // The session's own account, and the model its CLI served for the one in use.
    const plans = usePlans(s?.machine, view?.state.accounts, (m) => (m.ref === view?.state.model?.ref ? view?.state.servedModel : undefined));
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
            plans={plans}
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
    plans: Plans;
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
    // The provider of the model in use leads; the rest follow as the machine lists them.
    const home = groups.find((g) => g.models.some((m) => m.ref === currentRef))?.provider ?? groups[0]?.provider;
    const ordered = useMemo(() => [...groups].sort((a, b) => Number(b.provider === home) - Number(a.provider === home)), [groups, home]);
    const [query, setQuery] = useState("");
    const input = useRef<React.ComponentRef<typeof TextInput>>(null);
    const scroller = useRef<React.ComponentRef<typeof ScrollView>>(null);
    const q = query.trim().toLowerCase();
    const providerName = (id: string) => groups.find((g) => g.provider === id)?.providerName ?? id;

    const pick = (m: ModelSummary) => {
        void Haptics.selectionAsync().catch(() => undefined);
        props.onPick(m);
    };
    /** `where`: the group it's listed in (a model can be under Favorites and under its provider). `mixed`: among other providers' models, so it shows whose it is. */
    const row = (m: ModelSummary, where: string, mixed: boolean) => {
        const on = currentRef === m.ref;
        const starred = favs.includes(m.ref);
        // What stops it: marked as an account at its limit is (the desktop's "limit" tag).
        const stop = modelStop(props.plans.meter(m.provider), limitModel(m, props.plans.account(m.provider), props.plans.served?.(m)), mixed);
        return (
            <View key={`${where}:${m.ref}`} style={{ flexDirection: "row", alignItems: "center", marginHorizontal: 8, marginBottom: 2, borderRadius: radius.row, backgroundColor: on ? p.accentSoft : undefined }}>
                <Tap
                    feedback={on ? "dim" : "fill"}
                    accessibilityRole="button"
                    accessibilityLabel={[shortModel(m), mixed ? providerName(m.provider) : undefined, stop].filter(Boolean).join(", ")}
                    accessibilityState={{ selected: on }}
                    onPress={() => pick(m)}
                    style={{ flex: 1, flexDirection: "row", alignItems: "center", gap: 7, minHeight: 52, paddingLeft: 12, paddingRight: 4, borderRadius: radius.row }}
                >
                    {mixed ? <ProviderIcon id={m.provider} name={providerName(m.provider)} size={15} /> : null}
                    <T v="row" weight="500" numberOfLines={1} style={{ flexShrink: 1, fontSize: 16.5 }}>
                        {shortModel(m)}
                    </T>
                    {stop ? <Tag text="limit" tone="warn" label={stop} /> : null}
                    <View style={{ flex: 1 }} />
                    {on ? <Check size={18} color={p.accentText} strokeWidth={2.5} /> : null}
                </Tap>
                <Tap accessibilityRole="button" accessibilityLabel={starred ? `Remove ${shortModel(m)} from Favorites` : `Add ${shortModel(m)} to Favorites`} accessibilityState={{ selected: starred }} onPress={() => toggleFavorite(m.ref)} style={{ width: 48, height: 52, alignItems: "center", justifyContent: "center", borderRadius: radius.row }}>
                    <Star size={19} color={starred ? p.fg2 : p.fg4} fill={starred ? p.fg2 : "transparent"} strokeWidth={2} />
                </Tap>
            </View>
        );
    };
    const heading = (key: string, icon: React.ReactNode, label: string, first: boolean, provider?: string) => {
        // Its account near or at its plan's limit: "94%", or "limit".
        const badge = provider ? accountBadge(props.plans.meter(provider)) : undefined;
        return (
            <View key={key} accessible accessibilityRole="header" accessibilityLabel={badge ? `${label}, ${badge.reached ? "limit reached" : `${badge.text} of its plan used`}` : label} style={{ flexDirection: "row", alignItems: "center", gap: 7, marginHorizontal: 20, marginTop: first ? 4 : 14, marginBottom: 4 }}>
                {icon}
                <T v="label" tone="fg3">
                    {label}
                </T>
                {badge ? <Tag text={badge.text} tone={badge.reached ? "danger" : "warn"} /> : null}
            </View>
        );
    };

    let body: React.ReactNode;
    const note = (text: string) => (
        <T v="small" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 16 }}>
            {text}
        </T>
    );
    if (!list && props.unavailable) body = note(props.unavailable);
    else if (!list) body = <Loading color={p.fg3} style={{ padding: 30 }} />;
    else if (!groups.length) body = note("No models on this machine right now.");
    else if (q) {
        const words = q.split(/\s+/);
        const found = all.filter((m) => words.every((w) => `${shortModel(m)} ${m.name} ${m.id} ${providerName(m.provider)}`.toLowerCase().includes(w)));
        body = found.length ? found.map((m) => row(m, "found", true)) : note("No models match.");
    } else {
        const starred = all.filter((m) => favs.includes(m.ref));
        body = (
            <>
                {starred.length ? heading("h:fav", <Star size={14} color={p.fg3} fill={p.fg3} strokeWidth={2} />, "Favorites", true) : null}
                {starred.map((m) => row(m, FAVORITES, true))}
                {ordered.map((g, i) => [heading(`h:${g.provider}`, <ProviderIcon id={g.provider} name={g.providerName} size={15} />, g.providerName, !starred.length && i === 0, g.provider), ...g.models.map((m) => row(m, g.provider, false))])}
            </>
        );
    }

    const levels = takesEffort(current) ? effortLevels(current) : [];
    const footer =
        levels.length || props.fast ? (
            <View style={{ position: "absolute", left: 0, right: 0, bottom: 0, borderTopWidth: hairline, borderTopColor: p.line, paddingHorizontal: 16, paddingTop: 12, paddingBottom: insets.bottom + 6, gap: 9, backgroundColor: p.sheet }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 20, paddingHorizontal: 4 }}>
                    <T weight="600" style={{ fontSize: 14, lineHeight: 19 }}>
                        {levels.length ? "Effort" : "Fast mode"}
                    </T>
                    <View style={{ flex: 1 }} />
                    {current ? <ProviderIcon id={current.provider} name={providerName(current.provider)} size={13} /> : null}
                    <T v="meta" tone="fg3" numberOfLines={1} style={{ flexShrink: 1 }}>
                        {[shortModel(current), levels.length ? (effortOf(props.effort)?.label ?? "Default effort") : undefined].filter(Boolean).join(" · ")}
                    </T>
                </View>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                    {levels.length ? (
                        <View style={{ flex: 1 }}>
                            <EffortSlider levels={levels} value={props.effort} onChange={props.onEffort} />
                        </View>
                    ) : (
                        <View style={{ flex: 1 }} />
                    )}
                    {props.fast ? (
                        <Tap
                            accessibilityRole="switch"
                            accessibilityLabel="Fast mode"
                            accessibilityState={{ checked: props.fast.on, disabled: props.fast.busy }}
                            disabled={props.fast.busy}
                            onPress={props.fast.toggle}
                            style={{ width: 44, height: 44, borderRadius: 13, alignItems: "center", justifyContent: "center", backgroundColor: props.fast.on ? p.accentSoft : p.sheet2, opacity: props.fast.busy ? 0.5 : 1 }}
                        >
                            <Zap size={18} color={props.fast.on ? p.accentText : p.fg2} fill={props.fast.on ? p.accentText : "transparent"} strokeWidth={2} />
                        </Tap>
                    ) : null}
                </View>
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
                    paddingBottom: footer ? insets.bottom + 110 : insets.bottom + 14,
                }}
            >
                <View collapsable={false} style={{ backgroundColor: p.sheet, paddingBottom: 8 }}>
                    <SheetHeader title="Model" />
                    <View style={{ marginHorizontal: 16, height: 44, borderRadius: 14, flexDirection: "row", alignItems: "center", gap: 8, paddingLeft: 13, paddingRight: 4, backgroundColor: p.sheet2 }}>
                        <Search size={18} color={p.fg3} strokeWidth={2} />
                        <TextInput
                            ref={input}
                            onChangeText={(t) => {
                                setQuery(t);
                                scroller.current?.scrollTo({ y: 0, animated: false });
                            }}
                            placeholder="Search models"
                            placeholderTextColor={p.fg3}
                            autoCorrect={false}
                            autoCapitalize="none"
                            returnKeyType="search"
                            accessibilityLabel="Search models"
                            style={{ flex: 1, color: p.fg, fontSize: 16, height: 44 }}
                        />
                        {query ? (
                            <Tap
                                accessibilityRole="button"
                                accessibilityLabel="Clear search"
                                onPress={() => {
                                    input.current?.clear();
                                    setQuery("");
                                }}
                                style={{ width: 36, height: 36, alignItems: "center", justifyContent: "center" }}
                            >
                                <View style={{ width: 21, height: 21, borderRadius: 10.5, backgroundColor: p.fill3, alignItems: "center", justifyContent: "center" }}>
                                    <X size={13} color={p.fg2} strokeWidth={2.5} />
                                </View>
                            </Tap>
                        ) : null}
                    </View>
                </View>
                {body}
            </ScrollView>
            {footer}
        </>
    );
}

/** A small word in a soft fill: a limit near or reached. */
function Tag({ text, tone, label }: { text: string; tone: "warn" | "danger"; label?: string }) {
    const p = usePalette();
    return (
        <View accessibilityLabel={label} style={{ paddingHorizontal: 7, paddingVertical: 1, borderRadius: 7, backgroundColor: tone === "danger" ? p.dangerBg : p.warnBg }}>
            <T weight="600" style={{ fontSize: 11.5, lineHeight: 16, color: tone === "danger" ? p.danger : p.warn, fontVariant: ["tabular-nums"] }}>
                {text}
            </T>
        </View>
    );
}
