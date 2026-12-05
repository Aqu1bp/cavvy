// A default model for a machine (General: Model, Small model, Auto-mode
// reviewer): left to the machine, or one of its models, under its provider.
// Picking one takes effect at once and closes the sheet.

import { useEffect, useState } from "react";
import { View } from "react-native";
import { Loading } from "../../ui/Loading";
import { router, useLocalSearchParams } from "expo-router";
import * as Haptics from "expo-haptics";
import { models, settings } from "../../state/app";
import { useStore } from "../../state/store";
import { shortModel } from "../../composer/models";
import { errorText, updateSettings, useMachine, useOpen, useProviders } from "../../settings/data";
import { MODEL_KEYS, type ModelKey } from "../../settings/options";
import { Choice } from "../../ui/Choice";
import { markShown } from "../../ui/perf";
import { ProviderIcon } from "../../ui/ProviderIcon";
import { SheetScroll } from "../../ui/Sheet";
import { T } from "../../ui/Text";
import { usePalette } from "../../ui/theme";

export default function DefaultModel() {
    const { id, key } = useLocalSearchParams<{ id: string; key: ModelKey }>();
    const p = usePalette();
    const m = useMachine(id);
    const open = useOpen(m);
    const what = MODEL_KEYS[key as ModelKey] ?? MODEL_KEYS.model;
    const list = useStore(models, (all) => all[id ?? ""]);
    const now = useStore(settings, (all) => all[id ?? ""]?.[(key as ModelKey) ?? "model"]);
    const providers = useProviders(m).data;
    const [error, setError] = useState<string>();
    useEffect(() => markShown("default model sheet"), []);
    useEffect(() => {
        if (!m) return;
        return m.onOpen(() => {
            m.call("models.list", {})
                .then((r) => models.set((all) => ({ ...all, [m.id]: r })))
                .catch((e) => setError(errorText(e)));
        });
    }, [m]);
    // The reviewer answers one request at a time: an agent CLI (Claude Code, Codex) runs whole turns.
    const groups = (list ?? []).filter((g) => g.models.some((x) => !x.deprecated)).filter((g) => key !== "reviewModel" || providers?.find((x) => x.id === g.provider)?.kind !== "agent");
    const pick = (ref: string) => {
        if (!m) return;
        void Haptics.selectionAsync().catch(() => undefined);
        router.back();
        void updateSettings(m, { [key ?? "model"]: ref });
    };
    return (
        <SheetScroll title={what.title}>
            {!m ? (
                <T v="sub" tone="fg3" style={{ padding: 20 }}>
                    Not connected
                </T>
            ) : (
                <>
                    <Choice label={what.empty} on={!now} onPress={() => pick("")} />
                    {!list ? (
                        error ? (
                            <T v="sub" tone="danger" style={{ paddingHorizontal: 20, paddingVertical: 12 }}>
                                {error}
                            </T>
                        ) : open ? (
                            <Loading color={p.fg3} style={{ padding: 24 }} />
                        ) : (
                            <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 12 }}>
                                {m.name} isn't connected.
                            </T>
                        )
                    ) : null}
                    {groups.map((g) => (
                        <View key={g.provider} style={{ paddingTop: 14 }}>
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 20, paddingBottom: 4 }}>
                                <ProviderIcon id={g.provider} name={g.providerName} size={15} />
                                <T v="sub" tone="fg3">
                                    {g.providerName}
                                </T>
                            </View>
                            {g.models
                                .filter((x) => !x.deprecated)
                                .map((x) => (
                                    <Choice key={x.ref} label={shortModel(x)} on={now === x.ref} onPress={() => pick(x.ref)} />
                                ))}
                        </View>
                    ))}
                </>
            )}
        </SheetScroll>
    );
}
