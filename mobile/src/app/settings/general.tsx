// A machine's General settings, those worth changing from a phone: what new
// sessions start with, how a conversation goes, and whether Bypass may be
// chosen there. Each change takes effect as it's made (settings.update). The
// desktop's window and keyboard settings (editor, Enter sends, tool rows)
// aren't here: they're about a computer's screen.

import { useEffect } from "react";
import { Alert, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { MODE_LABELS } from "@shared/protocol";
import { effortLevels, effortOf } from "../../../../gui/src/lib/effort";
import { models, readSettings, settings } from "../../state/app";
import { useStore } from "../../state/store";
import { shortModel } from "../../composer/models";
import { EffortSlider } from "../../composer/EffortSlider";
import { updateSettings, useAway, useHello, useMachine, usePhaseOf } from "../../settings/data";
import { Group, Note, Page, Quiet, Row, SwitchRow, RowLine } from "../../settings/kit";
import { T } from "../../ui/Text";
import { FOLLOW_UP, IDLE, idleOf, MODEL_KEYS, WEB_SEARCH, type ModelKey } from "../../settings/options";
import { markShown } from "../../ui/perf";

export default function General() {
    const { id } = useLocalSearchParams<{ id: string }>();
    const m = useMachine(id);
    const away = useAway(m);
    const phase = usePhaseOf(m);
    const hello = useHello(m);
    const s = useStore(settings, (all) => all[id ?? ""]);
    const list = useStore(models, (all) => all[id ?? ""]);
    useEffect(() => markShown("general settings"), []);
    // The machine announces no change to its settings: asked each time this opens, and when it connects.
    useEffect(() => (m ? m.onOpen(() => readSettings(m)) : undefined), [m]);
    // The models' names, for the defaults chosen.
    useEffect(
        () =>
            m
                ? m.onOpen(() => {
                      if (!models.get()[m.id])
                          m.call("models.list", {}).then(
                              (r) => models.set((all) => ({ ...all, [m.id]: r })),
                              () => undefined,
                          );
                  })
                : undefined,
        [m],
    );
    if (!m)
        return (
            <Page title="General">
                <Note>Not connected</Note>
            </Page>
        );
    const off = !!away;
    const go = (pathname: string, params: Record<string, string>) => router.push({ pathname: pathname as never, params: { id: m.id, ...params } });
    const modelName = (k: ModelKey) => {
        const ref = s?.[k];
        if (!ref) return k === "model" ? MODEL_KEYS.model.empty : "Automatic";
        const found = list?.flatMap((g) => g.models).find((x) => x.ref === ref);
        return found ? shortModel(found) : ref.slice(ref.indexOf(":") + 1);
    };
    const allowBypass = (v: boolean) => {
        if (!v) return void updateSettings(m, { allowBypass: false });
        Alert.alert("Allow bypass mode?", "Sessions will run everything without asking: use it only in a sandbox or container.", [
            { text: "Cancel", style: "cancel" },
            { text: "Allow bypass mode", style: "destructive", onPress: () => void updateSettings(m, { allowBypass: true }) },
        ]);
    };
    return (
        <Page title="General" sub={m.name}>
            {away ? <Note tone={phase === "needs-you" ? "danger" : "fg3"}>{away}</Note> : null}
            {!s ? (
                away ? null : (
                    <Quiet />
                )
            ) : (
                <View pointerEvents={off ? "none" : "auto"} style={{ opacity: off ? 0.5 : 1 }}>
                    <Group title="Defaults for new sessions">
                        {(Object.keys(MODEL_KEYS) as ModelKey[]).map((k) => (
                            <Row key={k} label={MODEL_KEYS[k].title} value={modelName(k)} onPress={() => go("/settings/models", { key: k })} />
                        ))}
                        <Row label="Permission mode" value={MODE_LABELS[s.defaultMode ?? "default"].label} onPress={() => go("/settings/choose", { kind: "mode" })} />
                        {/* The composer's effort slider, with every level: it's where new sessions start, whatever their model. */}
                        <View style={{ paddingHorizontal: 14, paddingTop: 14, paddingBottom: 14, gap: 12 }}>
                            <RowLine />
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
                                <T v="row" weight="500" style={{ flex: 1 }}>
                                    Reasoning effort
                                </T>
                                <T tone="fg2" style={{ fontSize: 15, lineHeight: 20 }}>
                                    {effortOf(s.effort)?.label ?? "Provider's default"}
                                </T>
                            </View>
                            <EffortSlider levels={effortLevels(undefined)} value={s.effort} onChange={(effort) => void updateSettings(m, { effort })} />
                        </View>
                    </Group>
                    <Group title="Conversation">
                        <SwitchRow label="Show thinking" value={s.showThinking !== false} onChange={(v) => void updateSettings(m, { showThinking: v })} />
                        <SwitchRow label="Compact automatically" value={s.autoCompact !== false} onChange={(v) => void updateSettings(m, { autoCompact: v })} />
                        <Row
                            label="Messages sent while working"
                            value={FOLLOW_UP.find((x) => x.id === (s.followUpBehavior ?? "steer"))?.short}
                            onPress={() => go("/settings/choose", { kind: "followUp" })}
                        />
                        <Row
                            label="Compact while idle"
                            value={IDLE.find((x) => x.id === idleOf(s))?.label}
                            disabled={s.autoCompact === false}
                            onPress={() => go("/settings/choose", { kind: "idle" })}
                        />
                        <Row label="Web search" value={WEB_SEARCH.find((x) => x.id === (s.webSearch ?? "auto"))?.label} onPress={() => go("/settings/choose", { kind: "webSearch" })} />
                        <SwitchRow label="Browser" value={s.browser !== false} onChange={(v) => void updateSettings(m, { browser: v })} />
                        {hello?.platform === "darwin" ? <SwitchRow label="Simulator" value={s.simulator !== false} onChange={(v) => void updateSettings(m, { simulator: v })} /> : null}
                    </Group>
                    {/* On one of the user's servers Bypass can always be chosen: there's nothing to allow. */}
                    {s.bypassAlways ? null : (
                        <Group note="Lets sessions run everything without asking. Only for sandboxes and containers.">
                            <SwitchRow danger label="Allow bypass mode" value={!!s.allowBypass} onChange={allowBypass} />
                        </Group>
                    )}
                </View>
            )}
        </Page>
    );
}
