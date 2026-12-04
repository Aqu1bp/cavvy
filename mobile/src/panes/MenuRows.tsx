// The session menu's rows for its panes: its terminals (each to go back to, and a new one), its browser and its
// simulator where its machine has them, and, for a session that's one of a run's (Compare models), the run's other
// models to switch to, as the desktop's header does (gui/src/components/RunSwitcher.tsx). What the machine said last
// is kept, so the menu opens with these rows in place; they're asked for again each time it opens.

import { useEffect, useState } from "react";
import { router } from "expo-router";
import type { BrowserState, SimulatorState, TerminalInfo } from "@shared/protocol";
import { currentTab, tabLabel } from "../../../gui/src/lib/browser";
import { runStatus } from "../../../gui/src/lib/run-status";
import { keyOf, lists, splitKey, type OpenSession } from "../state/app";
import { shallowArray, useStore } from "../state/store";
import { sessionHref } from "../sessions/SessionRow";
import { Choice } from "../ui/Choice";
import { ProviderIcon } from "../ui/ProviderIcon";
import { usePalette } from "../ui/theme";
import { Globe, Plus, Smartphone, SquareTerminal } from "../ui/icons";

interface Known {
    terminals?: TerminalInfo[];
    browser?: BrowserState;
    simulator?: SimulatorState;
}

const known = new Map<string, Known>();

export function PaneRows({ sessionKey, s }: { sessionKey: string; s: OpenSession }) {
    const p = usePalette();
    const [k, setK] = useState<Known>(() => known.get(sessionKey) ?? {});
    const cwd = useStore(s.store, (x) => x.view?.state.cwd);
    const loaded = useStore(s.store, (x) => x.view !== undefined);

    useEffect(() => {
        if (!s.machine.open || !loaded) return;
        let gone = false;
        const got = (part: Known) => {
            const next = { ...(known.get(sessionKey) ?? {}), ...part };
            known.set(sessionKey, next);
            if (!gone) setK(next);
        };
        s.machine
            .call("terminal.list", {})
            .then((terminals) => got({ terminals }))
            .catch(() => undefined);
        s.machine
            .call("browser.state", { id: s.id })
            .then((browser) => got({ browser }))
            .catch(() => undefined);
        s.machine
            .call("simulator.state", { id: s.id })
            .then((simulator) => got({ simulator }))
            .catch(() => undefined);
        return () => {
            gone = true;
        };
    }, [s, sessionKey, loaded]);

    // The run this session is one of, and its sessions (archived ones are out of the way here too).
    const { machineId } = splitKey(sessionKey);
    const members = useStore(
        lists,
        (all) => {
            const list = all[machineId] ?? [];
            const run = list.find((x) => x.id === s.id)?.run;
            return run ? list.filter((x) => x.run?.id === run.id && !x.archived).sort((a, b) => a.createdAt - b.createdAt) : [];
        },
        shallowArray,
    );

    const terminals = (k.terminals ?? []).filter((t) => !t.login && (!cwd || t.cwd === cwd));
    // As the menu's openFromMenu (app/menu.tsx): the menu closes, and the pane opens over the session.
    const open = (pathname: string, params: Record<string, string> = {}) => {
        router.back();
        router.push({ pathname: pathname as never, params: { key: sessionKey, machine: s.machine.id, ...params } });
    };
    const icon = (Icon: typeof Globe) => <Icon size={20} color={p.fg2} />;
    const tab = currentTab(k.browser);

    return (
        <>
            {terminals.length ? (
                <>
                    {terminals.map((t, i) => (
                        <Choice
                            key={t.id}
                            label={t.script?.name ?? (terminals.length > 1 ? `Terminal ${i + 1}` : "Terminal")}
                            detail={t.exitCode !== undefined ? `Exited (${t.exitCode})` : undefined}
                            icon={icon(SquareTerminal)}
                            onPress={() => open("/terminal", { id: t.id, ...(t.script ? { title: t.script.name } : {}) })}
                        />
                    ))}
                    <Choice label="New terminal" icon={icon(Plus)} onPress={() => open("/terminal")} />
                </>
            ) : (
                <Choice label="Terminal" icon={icon(SquareTerminal)} onPress={() => open("/terminal")} />
            )}
            {k.browser && k.browser.status !== "unavailable" ? <Choice label="Browser" detail={tab ? tabLabel(tab) : undefined} icon={icon(Globe)} onPress={() => open("/browser")} /> : null}
            {k.simulator && k.simulator.status !== "unavailable" ? (
                <Choice
                    label="Simulator"
                    detail={k.simulator.device ? `${k.simulator.device.name}${k.simulator.status === "ready" ? " · Running" : ""}` : undefined}
                    icon={icon(Smartphone)}
                    onPress={() => open("/simulator")}
                />
            ) : null}
            {members.length > 1
                ? members.map((m) => (
                      <Choice
                          key={m.id}
                          label={m.run!.modelName}
                          detail={runStatus(m.status, m.run!.outcome).word}
                          on={m.id === s.id}
                          icon={<ProviderIcon id={m.run!.model.split(":")[0]!} size={20} />}
                          onPress={() => {
                              router.back();
                              if (m.id !== s.id) router.replace(sessionHref(keyOf(machineId, m.id)));
                          }}
                      />
                  ))
                : null}
        </>
    );
}
