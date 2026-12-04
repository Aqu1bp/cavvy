// Continue from your terminal: the Claude Code and Codex conversations started
// in a terminal, outside Cavvy, in a folder on a machine. Pick the machine and
// the folder; tap one to carry it on here (it's imported into a Cavvy session
// and opens). One already in Cavvy just opens.

import { onceEach, settleFolder } from "../../sessions/last-folder";
import { lastFolder, lastUsed } from "../../state/draft";
import { useEffect, useRef, useState } from "react";
import { Alert, View } from "react-native";
import { router } from "expo-router";
import type { CliSessionInfo, CliSessionsList } from "@shared/protocol";
import { ago, basename, tildify } from "../../../../gui/src/lib/format";
import { keyOf, say, seedSession } from "../../state/app";
import { RpcError } from "../../state/machine";
import { useStore } from "../../state/store";
import { goToSession, sessionHref } from "../../sessions/SessionRow";
import { cliPick, startPick } from "../../settings/cli";
import { agoText, errorText, useAway, useHello, useMachine, useProviders } from "../../settings/data";
import { Group, Note, Page, Quiet, Row, Verb } from "../../settings/kit";
import { markShown } from "../../ui/perf";
import { ProviderIcon } from "../../ui/ProviderIcon";

/** Using it here and in the terminal at once mixes the two. */
const STILL_OPEN = "Still open in a terminal";

export default function CliSessions() {
    const pick = useStore(cliPick);
    const m = useMachine(pick.machineId);
    const away = useAway(m);
    const hello = useHello(m);
    const providers = useProviders(m).data;
    const [list, setList] = useState<CliSessionsList>();
    const [error, setError] = useState<string>();
    const [busy, setBusy] = useState<string>();
    const [again, setAgain] = useState(0);
    useEffect(() => {
        startPick();
        markShown("cli sessions");
    }, []);
    // The machine's recent folders, for the folder to start in.
    useEffect(
        () =>
            m?.onOpen(() => {
                m.call("projects.recent", {})
                    .then((r) => {
                        const shown = onceEach(r.filter((x) => x.exists), m.hello?.platform);
                        const kept = lastUsed.get().cwd[m.id];
                        cliPick.set((x) => (x.machineId !== m.id ? x : { ...x, projects: shown, cwd: x.cwd === undefined || x.cwd === lastFolder(m.id) ? settleFolder(kept, shown, m.hello) : x.cwd }));
                    })
                    .catch(() => cliPick.set((x) => (x.machineId !== m.id ? x : { ...x, projects: x.projects ?? [] })));
            }),
        [m],
    );
    const cwd = pick.cwd;
    // Another machine or folder starts empty; asked again (back from an import), what's listed stays until the answer.
    const listed = useRef<string>(undefined);
    useEffect(() => {
        const where = `${m?.id}|${cwd}`;
        if (listed.current !== where) setList(undefined);
        listed.current = where;
        setError(undefined);
        if (!m || !cwd) return;
        let live = true;
        const off = m.onOpen(() => {
            m.call("cliSessions.list", { cwd })
                .then((r) => live && setList(r))
                .catch((e) => live && setError(errorText(e)));
        });
        return () => {
            live = false;
            off();
        };
    }, [m, cwd, again]);

    const source = (s: CliSessionInfo) => list?.sources.find((x) => x.source === s.source);
    const name = (s: CliSessionInfo) => source(s)?.name ?? s.source;
    // Turned on in Providers: read from the providers, which follow a change made there.
    const enabled = (s: CliSessionInfo) => providers?.find((x) => x.id === s.source)?.configured ?? source(s)?.enabled;
    const count = (s: CliSessionInfo) => `${s.messages}${s.partial ? "+" : ""} ${s.messages === 1 && !s.partial ? "message" : "messages"}`;

    const go = async (s: CliSessionInfo, trusted = false) => {
        if (!m || !cwd || busy) return;
        if (s.cavvyId) return goToSession(keyOf(m.id, s.cavvyId));
        if (!enabled(s)) return router.push({ pathname: "/settings/providers", params: { id: m.id } });
        setBusy(s.id);
        try {
            if (trusted) await m.call("projects.trust", { path: cwd, trust: true });
            const snap = await m.call("cliSessions.import", { cwd, source: s.source, id: s.id }, 120_000);
            const key = seedSession(m, snap);
            router.push(sessionHref(key));
            setAgain((n) => n + 1);
        } catch (e) {
            if (e instanceof RpcError && e.code === "needs_trust") {
                Alert.alert(`Trust ${basename(cwd)}?`, "Its settings can run commands on this machine.", [
                    { text: "Cancel", style: "cancel" },
                    { text: "Trust", onPress: () => void go(s, true) },
                ]);
            } else say(errorText(e) || "Couldn't import", "error");
        } finally {
            setBusy(undefined);
        }
    };

    const sessions = list?.sessions ?? [];
    const fresh = sessions.filter((s) => !s.cavvyId).sort((a, b) => b.updatedAt - a.updatedAt);
    const held = sessions.filter((s) => s.cavvyId);
    const moreHeld = (list?.sources ?? []).reduce((n, s) => n + s.moreInCavvy, 0);
    const more = (list?.sources ?? []).filter((s) => s.more > 0);
    const row = (s: CliSessionInfo) => (
        <Row
            key={`${s.source}:${s.id}`}
            round icon={<ProviderIcon id={s.source} name={name(s)} size={19} />}
            label={s.title}
            detail={[name(s), agoText(ago(s.updatedAt)), count(s), s.recent && !s.cavvyId ? STILL_OPEN : undefined].filter(Boolean).join(" · ")}
            detailTone={s.recent && !s.cavvyId ? "warn" : "fg3"}
            busy={busy === s.id}
            disabled={!!busy && busy !== s.id}
            right={busy === s.id ? undefined : <Verb label={s.cavvyId ? "Open" : enabled(s) ? "Import" : "Turn on"} tone={s.cavvyId || enabled(s) ? "accentText" : "fg3"} />}
            onPress={() => void go(s)}
        />
    );
    return (
        <Page title="Continue from your terminal">
            <Group>
                <Row label="Machine" value={m?.name ?? "None"} onPress={() => router.push({ pathname: "/settings/choose", params: { kind: "cliMachine" } })} />
                <Row label="Folder" value={cwd ? (pick.projects?.find((x) => x.path === cwd)?.name ?? basename(cwd)) : "Choose"} disabled={!m} onPress={() => router.push("/settings/folder")} />
            </Group>
            {!m ? (
                <Note>No machine connected</Note>
            ) : away ? (
                <Note>{away}</Note>
            ) : !cwd ? (
                pick.projects ? (
                    <Note>Choose a folder</Note>
                ) : (
                    <Quiet />
                )
            ) : error ? (
                <Group note={error}>
                    <Row label="Try again" tone="accentText" onPress={() => setAgain((n) => n + 1)} chevron={false} />
                </Group>
            ) : !list ? (
                <Quiet />
            ) : !sessions.length ? (
                <Note>{`No ${[...new Set(list.sources.map((s) => s.name))].join(" or ") || "Claude Code or Codex"} sessions in ${tildify(cwd, hello?.homeDir)}.`}</Note>
            ) : (
                <View>
                    {fresh.length ? <Group>{fresh.map(row)}</Group> : null}
                    {held.length || moreHeld ? (
                        <Group title="Already in Cavvy" note={moreHeld ? `${moreHeld} more already in Cavvy not shown` : undefined}>
                            {held.map(row)}
                        </Group>
                    ) : null}
                    {more.map((x) => (
                        <Note key={x.source}>{`${x.more} more ${x.name} ${x.more === 1 ? "session" : "sessions"} not shown`}</Note>
                    ))}
                </View>
            )}
        </Page>
    );
}
