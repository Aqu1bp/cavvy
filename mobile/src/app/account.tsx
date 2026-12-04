// The account a session's agent CLI uses, as the model picker's account list on the desktop: the session's one
// ticked; picking another switches it (the CLI goes on in a new thread with this conversation).

import { useEffect, useState } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Haptics from "expo-haptics";
import { sendsAccountPick } from "../../../gui/src/lib/account-pick";
import { openSession, say, type OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { accountDetail, accountOf, errText, loadAccounts, useAccounts } from "../control/actions";
import { Late, Note } from "../control/bits";
import { Choice } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";

export default function AccountSheet() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const s = openSession(decodeURIComponent(raw ?? ""));
    const insets = useSafeAreaInsets();
    useEffect(() => markShown("account sheet"), []);
    return (
        <View style={{ paddingBottom: insets.bottom + 12 }}>
            {s ? (
                <Accounts s={s} />
            ) : (
                <>
                    <SheetHeader title="Account" />
                    <Note text="This session's machine isn't connected." />
                </>
            )}
        </View>
    );
}

function Accounts({ s }: { s: OpenSession }) {
    const state = useStore(s.store, (x) => x.view?.state);
    const provider = state?.model?.provider;
    const list = useAccounts(s.machine, provider);
    const connected = usePhase(s.machine) === "open";
    const [error, setError] = useState<string>();
    const [tries, setTries] = useState(0);
    useEffect(() => {
        if (!provider || !connected) return;
        setError(undefined);
        loadAccounts(s.machine, provider).catch((e) => setError(errText(e, "Couldn't list accounts")));
    }, [s.machine, provider, connected, tries]);
    const current = accountOf(state, provider);
    const needed = !!provider && state?.accountNeeded === provider;
    const missing = !!list && !list.some((a) => a.id === current);
    let body: React.ReactNode;
    if (!provider || list === null) body = <Note text="This session's model has no accounts." />;
    else if (!list && !connected) body = <Note text={`${s.machine.name} isn't connected.`} />;
    else if (!list && error) body = <Note text={error} action={{ label: "Try again", run: () => setTries((n) => n + 1) }} />;
    else if (!list) body = <Late />;
    else
        body = (
            <>
                {missing || needed ? <Note text="This session's account was removed. Choose another." /> : null}
                {list.map((a) => (
                    <Choice
                        key={a.id}
                        label={a.name}
                        detail={accountDetail(a) || undefined}
                        on={a.id === current}
                        onPress={() => {
                            void Haptics.selectionAsync().catch(() => undefined);
                            router.back();
                            if (!sendsAccountPick(a.id, current ?? "default", { missing, needed })) return;
                            void s.machine.call("session.setAccount", { id: s.id, provider, accountId: a.id }, 120_000).catch((e) => say(errText(e, "Couldn't switch"), "error"));
                        }}
                    />
                ))}
            </>
        );
    return (
        <View>
            <SheetHeader title={`${state?.model?.providerName ?? "CLI"} account`} />
            {body}
        </View>
    );
}
