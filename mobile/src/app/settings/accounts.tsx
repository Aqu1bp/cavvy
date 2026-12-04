// An agent CLI's plan on a machine (Claude Code, Codex), as the desktop's
// Accounts shows it: how it stands, turning it on ("Use my plan") or off, and
// its accounts (each opens what's done with it), and Add account. Whether each
// is signed in comes from the CLI itself (accounts.list with refresh).

import { useEffect, useState } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import * as Clipboard from "expo-clipboard";
import type { AccountInfo, ProviderInfo } from "@shared/protocol";
import { commandIn } from "../../../../gui/src/lib/error-text";
import { say } from "../../state/app";
import type { Machine } from "../../state/machine";
import { accountStatus, errorText, planLabel, providersChanged, reloadProviders, useAway, useMachine, useProviders } from "../../settings/data";
import { Group, Note, Page, Quiet, Row } from "../../settings/kit";
import { markShown } from "../../ui/perf";
import { ProviderIcon } from "../../ui/ProviderIcon";
import { usePalette } from "../../ui/theme";
import { Check } from "../../ui/icons";

/** Long enough to read a sentence. */
const WARN_MS = 8000;

export default function Accounts() {
    const { id, provider } = useLocalSearchParams<{ id: string; provider: string }>();
    const m = useMachine(id);
    const away = useAway(m);
    const { data, loading } = useProviders(m);
    const pr = data?.find((x) => x.id === provider);
    useEffect(() => markShown("accounts"), []);
    if (!m || !pr)
        return (
            <Page title="Accounts" sub={m?.name}>
                {loading ? <Quiet /> : <Note>{away ?? "Not connected"}</Note>}
            </Page>
        );
    return <CliPlan m={m} pr={pr} away={away} />;
}

function CliPlan({ m, pr, away }: { m: Machine; pr: ProviderInfo; away?: string }) {
    const p = usePalette();
    const cli = pr.agentCli!;
    const installed = cli.installed !== false;
    const accounts = cli.accounts ?? [];
    const isDefault = (a: AccountInfo) => a.id === (cli.defaultAccount ?? "default");
    const main = accounts.find(isDefault) ?? accounts[0];
    const [busy, setBusy] = useState<"connect" | "refresh" | "off">();
    const [failure, setFailure] = useState<string>();

    // Whether each account is signed in, as the CLI says now.
    const refresh = async (shown: boolean) => {
        if (!m.open) return;
        if (shown) setBusy("refresh");
        try {
            await m.call("accounts.list", { provider: pr.id, refresh: true });
            await reloadProviders(m);
        } catch (e) {
            if (shown) setFailure(errorText(e));
        } finally {
            if (shown) setBusy(undefined);
        }
    };
    useEffect(() => {
        if (installed && (pr.configured || accounts.length > 1)) void refresh(false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    /** Turns the CLI on, after it's checked there that it's installed and signed in. */
    const connect = async () => {
        if (busy) return;
        setBusy("connect");
        setFailure(undefined);
        try {
            const r = await m.call("providers.connectCli", { provider: pr.id });
            // Signed in with an API key: what it costs goes to that key, so that's said instead, for longer.
            if (r.warning) say(r.warning, "info", undefined, WARN_MS);
            else say(`Using your ${cli.plan}`);
            await providersChanged(m);
        } catch (e) {
            setFailure(errorText(e));
        } finally {
            setBusy(undefined);
        }
    };
    // It can be turned on again: done at once, with Undo.
    const turnOff = async () => {
        setBusy("off");
        try {
            await m.call("providers.removeKey", { provider: pr.id });
            say(`Turned off ${pr.name}`, "info", {
                label: "Undo",
                run: async () => {
                    const r = await m.call("providers.connectCli", { provider: pr.id });
                    if (r.warning) say(r.warning, "info", undefined, WARN_MS);
                    await providersChanged(m);
                },
            });
            await providersChanged(m);
        } catch (e) {
            say(errorText(e), "error");
        } finally {
            setBusy(undefined);
        }
    };
    const command = failure ? commandIn(failure) : undefined;
    const copy = (text: string) => Clipboard.setStringAsync(text).then(() => say("Copied"));
    const single = accounts.length === 1 ? accounts[0] : undefined;
    const sub = !installed ? "Not installed" : !pr.configured ? "Not set up" : single ? (accountStatus(single) ?? single.email) : undefined;
    return (
        <Page title={pr.name} sub={m.name}>
            {away ? <Note>{away}</Note> : null}
            <View pointerEvents={away ? "none" : "auto"} style={{ opacity: away ? 0.5 : 1 }}>
                <Group>
                    <Row
                        round icon={<ProviderIcon id={pr.id} name={pr.name} size={19} />}
                        label={pr.name}
                        value={planLabel(main?.plan)}
                        detail={sub}
                        detailTone={single && accountStatus(single) ? "warn" : "fg3"}
                    />
                    {!installed ? <Row label="Copy install command" tone="accentText" detail={cli.install} mono onPress={() => void copy(cli.install)} /> : null}
                    {installed && !pr.configured ? <Row label={failure ? "Check again" : `Use my ${cli.plan}`} tone="accentText" busy={busy === "connect"} onPress={() => void connect()} /> : null}
                    {failure ? <Row label={failure} tone="danger" /> : null}
                    {command ? <Row label="Copy command" tone="accentText" detail={command} mono onPress={() => void copy(command)} /> : null}
                </Group>
                {installed && cli.multiAccount !== false ? (
                    <Group title="Accounts">
                        {accounts.map((a) => {
                            const meta = [a.email && a.id !== "default" ? a.name : undefined, planLabel(a.plan), accountStatus(a)].filter(Boolean).join(" · ");
                            return (
                                <Row
                                    key={a.id}
                                    label={a.email ?? a.name}
                                    detail={meta || undefined}
                                    detailTone={a.invalid || a.signedIn === false ? "warn" : "fg3"}
                                    right={isDefault(a) ? <Check size={18} color={p.fg} strokeWidth={2.4} accessibilityLabel="Default" /> : undefined}
                                    chevron
                                    onPress={() => router.push({ pathname: "/settings/account", params: { id: m.id, provider: pr.id, account: a.id } })}
                                />
                            );
                        })}
                        <Row label="Add account" tone="accentText" onPress={() => router.push({ pathname: "/settings/account", params: { id: m.id, provider: pr.id } })} />
                    </Group>
                ) : null}
                {installed ? (
                    <Group>
                        <Row label="Refresh status" busy={busy === "refresh"} onPress={() => void refresh(true)} chevron={false} />
                        {pr.configured ? <Row label="Turn off" tone="danger" busy={busy === "off"} onPress={() => void turnOff()} chevron={false} /> : null}
                    </Group>
                ) : null}
            </View>
        </Page>
    );
}
