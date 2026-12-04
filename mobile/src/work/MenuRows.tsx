// The session menu's rows for its work beyond the conversation: its sub-agents and its background commands, each
// while it has any, with how many run now (as the desktop's side panel counts them); and the project's scripts.

import { rowLive } from "../../../gui/src/lib/background";
import type { OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { openFromMenu } from "../sessions/menu-open";
import { Choice } from "../ui/Choice";
import { usePalette } from "../ui/theme";
import { Bot, Play, SquareTerminal } from "../ui/icons";
import { running, useWork } from "./state";

export function WorkChoices({ sessionKey, s }: { sessionKey: string; s: OpenSession }) {
    const p = usePalette();
    const work = useWork(s);
    const more = useStore(s.store, (x) => x.view?.agentsMore !== undefined);
    const cwd = useStore(s.store, (x) => x.view?.state.cwd);
    const agents = running(work.agents);
    const asks = work.agents.some((r) => r.status === "waiting" && rowLive(r));
    const commands = running(work.commands);
    return (
        <>
            {work.agents.length || more ? (
                <Choice
                    label="Agents"
                    detail={asks ? "Needs you" : agents ? `${agents} running` : undefined}
                    icon={<Bot size={20} color={p.fg2} />}
                    onPress={() => openFromMenu("/agents", sessionKey)}
                />
            ) : null}
            {work.commands.length || work.watches.length ? (
                <Choice
                    label="Background tasks"
                    detail={commands ? `${commands} running` : undefined}
                    icon={<SquareTerminal size={20} color={p.fg2} />}
                    onPress={() => openFromMenu("/background", sessionKey)}
                />
            ) : null}
            {cwd ? <Choice label="Scripts" icon={<Play size={20} color={p.fg2} />} onPress={() => openFromMenu("/scripts", sessionKey)} /> : null}
        </>
    );
}
