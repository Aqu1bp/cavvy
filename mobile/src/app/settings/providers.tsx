// A machine's providers, grouped as on the desktop: the plans of the agent
// CLIs (each opens its accounts), API keys (add one, or take one away), the
// models on that machine, and web search. A key typed here goes to that
// machine; it's never shown again, only its masked form.

import { useEffect } from "react";
import { Alert, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import type { ProviderInfo } from "@shared/protocol";
import { say } from "../../state/app";
import type { Machine } from "../../state/machine";
import { errorText, planLabel, providersChanged, useAway, useMachine, useProviders } from "../../settings/data";
import { Group, Note, Page, Quiet, Row, Verb } from "../../settings/kit";
import { markShown } from "../../ui/perf";
import { ProviderIcon } from "../../ui/ProviderIcon";
import { usePalette } from "../../ui/theme";
import { Plus } from "../../ui/icons";

export default function Providers() {
    const p = usePalette();
    const { id } = useLocalSearchParams<{ id: string }>();
    const m = useMachine(id);
    const away = useAway(m);
    const { data, error, loading } = useProviders(m);
    useEffect(() => markShown("providers"), []);
    if (!m)
        return (
            <Page title="Providers">
                <Note>Not connected</Note>
            </Page>
        );
    const list = data ?? [];
    const models = list.filter((x) => !x.search);
    const groups = [
        { title: "Subscriptions", list: models.filter((x) => x.agentCli) },
        { title: "API keys", list: models.filter((x) => !x.agentCli && !x.local) },
        { title: `On ${m.name}`, list: models.filter((x) => !x.agentCli && x.local) },
        { title: "Web search", list: list.filter((x) => x.search) },
    ];
    return (
        <Page title="Providers" sub={m.name}>
            {away ? <Note>{away}</Note> : null}
            {error && !data ? <Note tone="danger">{error}</Note> : null}
            {loading ? <Quiet /> : null}
            {data ? (
                <View pointerEvents={away ? "none" : "auto"} style={{ opacity: away ? 0.5 : 1 }}>
                    {groups.map((g) =>
                        // API keys always shows, for the row that adds one.
                        g.list.length || g.title === "API keys" ? (
                            <Group key={g.title} title={g.title} note={g.title === "API keys" ? `Kept on ${m.name}, sent only to their provider.` : undefined}>
                                {g.title === "API keys" ? <Row round icon={<Plus size={19} color={p.accent} strokeWidth={2} />} label="Add a key" tone="accentText" onPress={() => router.push({ pathname: "/settings/key", params: { id: m.id } })} /> : null}
                                {g.list.map((pr) => (pr.agentCli ? <CliRow key={pr.id} m={m} pr={pr} /> : <KeyRow key={pr.id} m={m} pr={pr} />))}
                            </Group>
                        ) : null,
                    )}
                </View>
            ) : null}
        </Page>
    );
}

/** Claude Code, Codex: its plan and state; its accounts and what's done with them, a screen of their own. */
function CliRow({ m, pr }: { m: Machine; pr: ProviderInfo }) {
    const cli = pr.agentCli!;
    const accounts = cli.accounts ?? [];
    const main = accounts.find((a) => a.id === (cli.defaultAccount ?? "default")) ?? accounts[0];
    const single = accounts.length === 1 ? accounts[0] : undefined;
    const problem = single?.invalid ? "Unavailable" : single?.signedIn === false ? "Not signed in" : undefined;
    const sub = cli.installed === false ? "Not installed" : !pr.configured ? "Not set up" : (problem ?? single?.email ?? (accounts.length > 1 ? `${accounts.length} accounts` : undefined));
    return (
        <Row
            round icon={<ProviderIcon id={pr.id} name={pr.name} size={19} />}
            label={pr.name}
            value={planLabel(main?.plan)}
            detail={sub}
            detailTone={problem ? "warn" : "fg3"}
            onPress={() => router.push({ pathname: "/settings/accounts", params: { id: m.id, provider: pr.id } })}
        />
    );
}

/** A provider used with a key: its key as stored (masked), or what's missing; tapped, Add or Remove. */
function KeyRow({ m, pr }: { m: Machine; pr: ProviderInfo }) {
    const removable = pr.requiresKey && pr.configured && !pr.source?.startsWith("$");
    const sub = pr.masked ?? (!pr.configured ? (pr.requiresKey ? "Not set up" : pr.id === "vertex" ? "Run cavvy auth add vertex in a terminal" : "Set up in the terminal") : undefined);
    const remove = () =>
        Alert.alert(`Remove the ${pr.name} key?`, `You'll need to add it again to use ${pr.name}.`, [
            { text: "Cancel", style: "cancel" },
            {
                text: "Remove key",
                style: "destructive",
                onPress: () =>
                    void m
                        .call("providers.removeKey", { provider: pr.id })
                        .then(() => {
                            say(`Removed the ${pr.name} key`);
                            return providersChanged(m);
                        })
                        .catch((e) => say(errorText(e), "error")),
            },
        ]);
    return (
        <Row
            round icon={<ProviderIcon id={pr.id} name={pr.name} size={19} />}
            label={pr.name}
            value={pr.source && pr.source !== "local" ? pr.source : pr.local ? "local" : undefined}
            detail={sub}
            mono={!!pr.masked}
            chevron={false}
            onPress={removable ? remove : pr.requiresKey && !pr.configured ? () => router.push({ pathname: "/settings/key", params: { id: m.id, provider: pr.id } }) : undefined}
            right={removable ? <Verb label="Remove" tone="danger" /> : pr.requiresKey && !pr.configured ? <Verb label="Add key" /> : undefined}
        />
    );
}
