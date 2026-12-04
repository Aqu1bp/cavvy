// A session's menu: where it is, then what you can open or do in it, grouped:
// its work (changes, agents, terminal…), the session itself (find, fork,
// rewind…), and keeping it (rename, pin, archive, delete).

import { useEffect } from "react";
import { View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { tildify } from "../../../gui/src/lib/format";
import { UNDO_DELETE_MS } from "../../../gui/src/lib/toasts";
import { machineById, openSession, rowByKey, say, splitKey } from "../state/app";
import { useStore } from "../state/store";
import { shortModel } from "../composer/models";
import { Choice } from "../ui/Choice";
import { markShown } from "../ui/perf";
import { SheetScroll } from "../ui/Sheet";
import { hairline, usePalette } from "../ui/theme";
import { AlarmClock, AlarmClockOff, Archive, CircleCheck, PenLine, Pin, Trash2 } from "../ui/icons";
import { archiveSession, settleSession, wakeSession } from "../control/actions";
import { isSnoozed } from "../../../gui/src/lib/session-order";
import { wakeTime } from "../../../gui/src/lib/format";
import { ControlRows } from "../control/MenuRows";
import { openFromMenu } from "../sessions/menu-open";
import { WorkChoices } from "../work/MenuRows";
import { ChangesChoice } from "../git/ChangesChoice";
import { SessionChoices } from "../plans/MenuRows";
import { McpChoices } from "../mcp/MenuRows";
import { PaneRows } from "../panes/MenuRows";


/** A quiet line between the menu's groups. */
function Gap() {
    const p = usePalette();
    return <View style={{ height: hairline, backgroundColor: p.line, marginHorizontal: 20, marginTop: 4, marginBottom: 6 }} />;
}

export default function Menu() {
    const { key: raw } = useLocalSearchParams<{ key: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    useEffect(() => markShown("menu sheet"), []);
    const s = openSession(sessionKey);
    if (!s) return null;
    return <MenuFor sessionKey={sessionKey} s={s} />;
}

function MenuFor({ sessionKey, s }: { sessionKey: string; s: NonNullable<ReturnType<typeof openSession>> }) {
    const p = usePalette();
    const row = rowByKey(sessionKey);
    const view = useStore(s.store, (x) => x.view);
    const machine = machineById(splitKey(sessionKey).machineId);
    const state = view?.state;
    const where = [state?.cwd ? tildify(state.cwd, machine?.hello?.homeDir) : row?.projectName, state?.branch].filter(Boolean).join(" · ");
    const pinned = row?.pinned ?? false;
    const archived = row === undefined && !!view;
    const open = (pathname: string, params?: Record<string, string>) => openFromMenu(pathname, sessionKey, params);
    void open;
    return (
        <SheetScroll title={state?.title || row?.title || "Session"} sub={[machine?.name, state?.model ? shortModel(state.model) : undefined, where].filter(Boolean).join(" · ")}>

            {/* Its work. Changes (git) */}
            <ChangesChoice s={s} onPress={() => open("/changes")} />
            {/* Its work. Agents, background tasks, scripts */}
            <WorkChoices sessionKey={sessionKey} s={s} />
            {/* Its work. Terminal, browser, simulator, compare */}
            <PaneRows sessionKey={sessionKey} s={s} />
            <Gap />

            {/* The session. Find, plan, goal, schedule */}
            <SessionChoices sessionKey={sessionKey} state={state} open={open} />
            {/* The session. Fork, rewind, compact, export, account, restart */}
            <ControlRows s={s} view={view} title={state?.title || row?.title || "Session"} open={open} />
            {/* The session. MCP servers */}
            <McpChoices state={state} open={open} />
            <Gap />

            <Choice label="Rename" icon={<PenLine size={20} color={p.fg2} />} onPress={() => openFromMenu("/pick", sessionKey, { kind: "rename" })} />
            {!archived ? (
                <Choice
                    label={pinned ? "Unpin" : "Pin"}
                    icon={<Pin size={20} color={p.fg2} />}
                    onPress={() => {
                        void s.machine.call("session.pin", { id: s.id, pinned: !pinned }).catch((e: Error) => say(e.message, "error"));
                        router.back();
                    }}
                />
            ) : null}
            {!archived && row && row.status !== "running" && row.status !== "waiting" ? (
                <Choice
                    label={row.settled ? "Back in play" : "Settle"}
                    icon={<CircleCheck size={20} color={p.fg2} />}
                    onPress={() => {
                        router.back();
                        void settleSession(s.machine, s.id, !row.settled);
                    }}
                />
            ) : null}
            {/* As the desktop's row menu: Wake now while it's snoozed; Snooze, but not while it waits on you. */}
            {!archived && row && isSnoozed(row) ? (
                <Choice
                    label="Wake now"
                    detail={`Wakes ${wakeTime(row.snoozedUntil!, Date.now(), true)}`}
                    icon={<AlarmClockOff size={20} color={p.fg2} />}
                    onPress={() => {
                        router.back();
                        void wakeSession(s.machine, s.id);
                    }}
                />
            ) : null}
            {!archived && row && row.status !== "waiting" ? <Choice label="Snooze…" icon={<AlarmClock size={20} color={p.fg2} />} onPress={() => openFromMenu("/snooze", sessionKey)} /> : null}
            {!archived && row?.status !== "waiting" ? (
                <Choice
                    label="Archive"
                    icon={<Archive size={20} color={p.fg2} />}
                    // A session in a worktree of its own asks first whether that goes too (over the menu, before it closes).
                    onPress={() => void archiveSession(s.machine, s.id, state?.title, () => router.dismissAll())}
                />
            ) : null}
            <Choice
                label="Delete"
                tone={p.danger}
                icon={<Trash2 size={20} color={p.danger} />}
                onPress={() => {
                    router.dismissAll();
                    const { machine: m, id } = s;
                    void m
                        .call("session.delete", { id })
                        // Never saved: nothing for Undo to bring back.
                        .then((r) => (r?.unsaved ? say("Deleted") : say("Deleted", "info", { label: "Undo", run: async () => void (await m.call("session.restore", { id })) }, UNDO_DELETE_MS)))
                        .catch((e: Error) => say(e.message || "Couldn't delete", "error"));
                }}
            />
        </SheetScroll>
    );
}
