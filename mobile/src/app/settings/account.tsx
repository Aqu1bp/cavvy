// One of an agent CLI's accounts, in a sheet: make it the default, rename it,
// or remove it. Without an account: a new one, by name. Signing an account in
// runs the CLI's own sign-in in a terminal, which the phone doesn't have: the
// sheet says where to do it.

import { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AccountInfo, ProviderInfo } from "@shared/protocol";
import { say } from "../../state/app";
import type { Machine } from "../../state/machine";
import { accountStatus, errorText, planLabel, PROVIDERS, providersChanged, useKept, uuid, useMachine, useOpen } from "../../settings/data";
import { Field } from "../../settings/kit";
import { Button } from "../../ui/Button";
import { Choice } from "../../ui/Choice";
import { markShown } from "../../ui/perf";
import { SheetHeader } from "../../ui/Sheet";
import { T } from "../../ui/Text";
import { usePalette } from "../../ui/theme";
import { Check, LogIn, PenLine, Trash2 } from "../../ui/icons";

/** An account's sign-in, as the desktop runs it: in a new terminal on its machine, where the CLI asks what it needs. */
function signInTerminal(m: Machine, provider: string, a: { id: string; name: string }) {
    router.push({ pathname: "/terminal", params: { machine: m.id, login: `${provider}:${a.id}`, title: `Sign in · ${a.name}` } });
}

const nameError = (name: string) =>
    /^[a-zA-Z0-9][a-zA-Z0-9 _.-]{0,63}$/.test(name) && name === name.trim() && !name.includes("..") ? undefined : "Use 1–64 plain characters, starting with a letter or number, without '..'.";

export default function AccountSheet() {
    const { id, provider, account } = useLocalSearchParams<{ id: string; provider: string; account?: string }>();
    const insets = useSafeAreaInsets();
    const m = useMachine(id);
    const pr = useKept<ProviderInfo[]>(m, PROVIDERS)?.find((x) => x.id === provider);
    const a = account ? pr?.agentCli?.accounts?.find((x) => x.id === account) : undefined;
    useEffect(() => markShown("account sheet"), []);
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            {!m || !pr ? (
                <SheetHeader title="Not connected" />
            ) : account ? (
                a ? (
                    <Actions m={m} provider={provider!} a={a} isDefault={a.id === (pr.agentCli?.defaultAccount ?? "default")} />
                ) : (
                    <SheetHeader title="Account" />
                )
            ) : (
                <NameForm m={m} provider={provider!} />
            )}
        </View>
    );
}

function Actions({ m, provider, a, isDefault }: { m: Machine; provider: string; a: AccountInfo; isDefault: boolean }) {
    const p = usePalette();
    const [renaming, setRenaming] = useState(false);
    if (renaming) return <NameForm m={m} provider={provider} a={a} />;
    const status = accountStatus(a);
    const run = (fn: () => Promise<unknown>, done?: string) => {
        router.back();
        void fn()
            .then(() => {
                if (done) say(done);
                return providersChanged(m);
            })
            .catch((e) => say(errorText(e), "error"));
    };
    const remove = () =>
        Alert.alert(`Remove ${a.name}?`, a.managed && !a.invalid ? "Deletes the folder Cavvy made for it." : "Its folder stays as it is.", [
            { text: "Cancel", style: "cancel" },
            { text: "Remove", style: "destructive", onPress: () => run(() => m.call("accounts.remove", { provider, id: a.id, confirmedFolder: a.folder }), `Removed ${a.name}`) },
        ]);
    return (
        <View>
            <SheetHeader title={a.email ?? a.name} />
            <View style={{ paddingHorizontal: 20, paddingBottom: 10, gap: 3 }}>
                {[a.email ? a.name : undefined, planLabel(a.plan)].filter(Boolean).length ? (
                    <T v="sub" tone="fg3">
                        {[a.email ? a.name : undefined, planLabel(a.plan)].filter(Boolean).join(" · ")}
                    </T>
                ) : null}
                {status ? (
                    <T v="sub" tone="warn">
                        {status}
                    </T>
                ) : null}
            </View>
            <Choice
                label={a.signedIn ? "Sign in again" : "Sign in"}
                icon={<LogIn size={20} color={p.fg2} />}
                onPress={() => {
                    router.back();
                    signInTerminal(m, provider, a);
                }}
            />
            {isDefault ? null : <Choice label="Make default" icon={<Check size={20} color={p.fg2} />} onPress={() => run(() => m.call("accounts.setDefault", { provider, id: a.id }))} />}
            {a.id === "default" ? null : (
                <>
                    <Choice label="Rename" icon={<PenLine size={20} color={p.fg2} />} onPress={() => setRenaming(true)} />
                    <Choice label="Remove" tone={p.danger} icon={<Trash2 size={20} color={p.danger} />} onPress={remove} />
                </>
            )}
        </View>
    );
}

/** A new account's name, or a new name for one. */
function NameForm({ m, provider, a }: { m: Machine; provider: string; a?: AccountInfo }) {
    const open = useOpen(m);
    const name = useRef(a?.name ?? "");
    const [typed, setTyped] = useState(!!a?.name);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string>();
    const save = async () => {
        const n = name.current.trim();
        if (busy || !n) return;
        const bad = nameError(n);
        if (bad) return setError(bad);
        setBusy(true);
        setError(undefined);
        try {
            if (a) await m.call("accounts.rename", { provider, id: a.id, name: n });
            else {
                // A new account is signed in at once, as on the desktop.
                const made = await m.call("accounts.add", { provider, id: uuid(), name: n });
                router.back();
                signInTerminal(m, provider, made);
                void providersChanged(m);
                return;
            }
            router.back();
            say("Renamed");
            void providersChanged(m);
        } catch (e) {
            setError(errorText(e));
            setBusy(false);
        }
    };
    return (
        <View>
            <SheetHeader title={a ? "Rename" : "New account"} />
            <View style={{ paddingHorizontal: 20, paddingTop: 8, gap: 14 }}>
                <Field
                    autoFocus
                    defaultValue={a?.name}
                    selectTextOnFocus={!!a}
                    placeholder="Work"
                    maxLength={64}
                    returnKeyType="done"
                    accessibilityLabel="Account name"
                    onChangeText={(t) => {
                        name.current = t;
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
                <Button kind="ink" size="lg" label={a ? "Rename" : "Add account"} busy={busy} disabled={!typed || !open} onPress={() => void save()} />
            </View>
        </View>
    );
}
