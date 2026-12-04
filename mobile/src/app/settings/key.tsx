// An API key for a machine: for one provider, or any (the machine tells by the
// key whose it is). Typed, then saved: the one setting here that waits for
// Save. The key goes to the machine and isn't shown again.

import { useEffect, useRef, useState } from "react";
import { Linking, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ProviderInfo } from "@shared/protocol";
import { say } from "../../state/app";
import { errorText, PROVIDERS, providersChanged, useKept, useMachine, useOpen } from "../../settings/data";
import { Field } from "../../settings/kit";
import { Button } from "../../ui/Button";
import { markShown } from "../../ui/perf";
import { SheetHeader } from "../../ui/Sheet";
import { T } from "../../ui/Text";

export default function KeySheet() {
    const { id, provider } = useLocalSearchParams<{ id: string; provider?: string }>();
    const insets = useSafeAreaInsets();
    const m = useMachine(id);
    const open = useOpen(m);
    const pr = useKept<ProviderInfo[]>(m, PROVIDERS)?.find((x) => x.id === provider);
    const key = useRef("");
    const [typed, setTyped] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    useEffect(() => markShown("key sheet"), []);
    const name = pr?.name ?? provider;
    const save = async () => {
        if (!m || busy || !key.current.trim()) return;
        setBusy(true);
        setError(undefined);
        try {
            const r = await m.call("providers.setKey", { ...(provider ? { provider } : {}), key: key.current.trim() });
            key.current = "";
            router.back();
            say(r.warning ?? (name ? `Saved the ${name} key ${r.masked}` : `Saved a ${r.provider} key ${r.masked}`));
            void providersChanged(m);
        } catch (e) {
            setError(errorText(e));
            setBusy(false);
        }
    };
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            <SheetHeader title={name ? `${name} key` : "Add a key"} />
            <View style={{ paddingHorizontal: 20, paddingTop: 8, gap: 14 }}>
                {!m ? (
                    <T v="sub" tone="fg3">
                        Not connected
                    </T>
                ) : null}
                <Field
                    autoFocus
                    secureTextEntry
                    textContentType="none"
                    autoComplete="off"
                    importantForAutofill="no"
                    returnKeyType="done"
                    placeholder={name ? `Paste your ${name} key` : "Paste a key from any provider"}
                    accessibilityLabel={name ? `${name} key` : "API key"}
                    onChangeText={(t) => {
                        key.current = t;
                        setTyped(!!t.trim());
                        setError(undefined);
                    }}
                    onSubmitEditing={() => void save()}
                />
                {error ? (
                    <T v="sub" tone="danger" selectable>
                        {error}
                    </T>
                ) : null}
                <Button kind="ink" size="lg" label="Save" busy={busy} disabled={!typed || !open} onPress={() => void save()} />
                {pr?.keyUrl && !pr.configured ? <Button kind="quiet" label="Get a key" onPress={() => void Linking.openURL(pr.keyUrl!)} /> : null}
            </View>
        </View>
    );
}
