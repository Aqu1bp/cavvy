// The session menu's rows for the session as a whole: fork, rewind, compact, share as Markdown, its CLI's account,
// restart its CLI. Each shows only where it applies, as the desktop offers it (Header.tsx's menu, the command
// palette, the model picker's accounts, /tasks restart).

import { useEffect } from "react";
import { router } from "expo-router";
import type { SessionView } from "@shared/timeline";
import type { OpenSession } from "../state/app";
import { Choice } from "../ui/Choice";
import { usePalette } from "../ui/theme";
import { GitFork, History, RotateCw, Share, Shrink, UserRound } from "../ui/icons";
import { busyNotIdle } from "../../../gui/src/lib/session-status";
import { latestForkAnchor } from "../../../gui/src/lib/fork";
import { accountOf, compact, fork, loadAccounts, restartAgent, shareMarkdown, switchable, useAccounts } from "./actions";

export function ControlRows({ s, view, title, open }: { s: OpenSession; view: SessionView | undefined; title: string; open: (pathname: string, params?: Record<string, string>) => void }) {
    const p = usePalette();
    const state = view?.state;
    const provider = state?.model?.provider;
    const list = useAccounts(s.machine, provider);
    // Asked again each time the menu opens (one added on the Mac since); what was heard before shows meanwhile.
    useEffect(() => {
        if (provider) void loadAccounts(s.machine, provider).catch(() => undefined);
    }, [s.machine, provider]);
    if (!view || !state) return null;
    const anchor = latestForkAnchor(view.turns);
    // Rewind and Compact are listed as the desktop lists them: the session's state doesn't say whether either can be
    // done, and the machine says why not when it can't ("Nothing to compact yet", the rewind sheet's own note). Compact
    // waits for a reply under way, as the desktop's does; an idle compaction gives way to it.
    const current = accountOf(state, provider);
    const name = state.model?.providerName ?? "agent";
    const icon = (I: typeof GitFork) => <I size={20} color={p.fg2} />;
    const close = (then: () => void) => {
        router.back();
        then();
    };
    return (
        <>
            {anchor ? <Choice label="Fork" detail="From the latest response" icon={icon(GitFork)} onPress={() => close(() => void fork(s, anchor))} /> : null}
            <Choice label="Rewind…" icon={icon(History)} onPress={() => open("/rewind")} />
            <Choice label="Compact conversation" icon={icon(Shrink)} disabled={busyNotIdle(state)} onPress={() => close(() => compact(s))} />
            {view.turns.length ? <Choice label="Share as Markdown" icon={icon(Share)} onPress={() => close(() => void shareMarkdown(s, title))} /> : null}
            {switchable(list, state, provider) ? (
                <Choice label="Account" detail={list.find((a) => a.id === current)?.name ?? "Removed account"} icon={icon(UserRound)} onPress={() => open("/account")} />
            ) : null}
            {list ? <Choice label={`Restart ${name}`} icon={icon(RotateCw)} onPress={() => restartAgent(s, state, name, () => router.back())} /> : null}
        </>
    );
}
