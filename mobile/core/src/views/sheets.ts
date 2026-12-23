// What the window asks over whatever's on screen: its dialogs, each a page here, and its toasts. The window's own code
// opens them by setting a signal; this says which are up, so whatever asks on a Mac asks on the phone.

import { createEffect, createRoot, createSignal, on, untrack } from "solid-js";
import { app, backgroundAsked, connOn, dismissToast, homeOn, machineOf, rowOf, setTrustRequest, toasts, trustRequest } from "../../../../gui/src/state/app";
import { archiveRequest, askSideChat, setAskSideChat, commitRequest, contextCardOpen, folderPickerOpen, gitDialog, mcpOpen, modelPickerOpen, modePickerOpen, planDialog, rewindOpen, setArchiveRequest, setCommitRequest, setContextCardOpen, setFolderPickerOpen, setGitDialog, setMcpOpen, setModelPickerOpen, setModePickerOpen, setPlanDialog, setRewindOpen, setSettingsTab, settingsTab } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { machineList } from "../hub";
import { closeRun, runOpen } from "../compare";
import { view } from "../view";
import { reachable } from "./sessions";
import { setTerminalUp, terminalUp } from "./terminal";

/** The session whose background work was asked for (/tasks). */
const [workOf, setWorkOf] = createSignal<string>();
createRoot(() => createEffect(on(backgroundAsked, () => void setWorkOf(app.activeId), { defer: true })));

/** Each: whether it's up, with what, and how it's put away. In the order they'd cover each other. */
const ASKS: Record<string, { up: () => Record<string, unknown> | undefined; away: () => void }> = {
    trust: { up: () => trustRequest() && {}, away: () => void setTrustRequest(undefined) },
    folder: { up: () => folderPickerOpen() && {}, away: () => { const r = folderPickerOpen(); setFolderPickerOpen(undefined); r?.then(undefined); } },
    run: { up: () => (runOpen() ? {} : undefined), away: closeRun },
    archive: { up: () => archiveRequest() && {}, away: () => void setArchiveRequest(undefined) },
    rewind: { up: () => (rewindOpen() && app.activeId ? { id: app.activeId } : undefined), away: () => void setRewindOpen(false) },
    plan: { up: () => { const p = planDialog(); return p && { id: p.sessionId, plan: p.planId, kind: p.kind }; }, away: () => void setPlanDialog(undefined) },
    commit: { up: () => { const c = commitRequest(); return c && { id: c.id, paths: c.paths }; }, away: () => void setCommitRequest(undefined) },
    git: { up: () => { const g = gitDialog(); return g && { kind: g.kind, cwd: g.cwd, id: g.sessionId, query: g.query }; }, away: () => void setGitDialog(undefined) },
    mcp: { up: () => mcpOpen() && app.activeId ? { id: app.activeId, focus: mcpOpen()!.focus } : undefined, away: () => void setMcpOpen(undefined) },
    models: { up: () => (modelPickerOpen() ? { id: app.activeId } : undefined), away: () => void setModelPickerOpen(false) },
    modes: { up: () => (modePickerOpen() ? { id: app.activeId } : undefined), away: () => void setModePickerOpen(false) },
    context: { up: () => (contextCardOpen() && app.activeId ? { id: app.activeId } : undefined), away: () => void setContextCardOpen(false) },
    aside: { up: () => { const id = askSideChat(); return id ? { id } : undefined; }, away: () => void setAskSideChat(undefined) },
    work: { up: () => (workOf() ? { id: workOf() } : undefined), away: () => void setWorkOf(undefined) },
    terminal: { up: () => terminalUp() && { ...terminalUp()! }, away: () => void setTerminalUp(undefined) },
    // /usage, /plugins and /theme each to their own page.
    settings: { up: () => settingsTab() && ({ usage: { page: "usage" }, plugins: { page: "plugins", key: (app.activeId ? machineOf(app.activeId) : homeOn()) ?? machineList()[0]?.key }, appearance: { page: "appearance" } } as Record<string, Record<string, unknown>>)[settingsTab()!] || (settingsTab() ? {} : undefined), away: () => void setSettingsTab(undefined) },
};

view("sheets", () => () => ({
    up: Object.entries(ASKS).flatMap(([name, a]) => { const up = a.up(); if (!up) return []; const { page = name, ...params } = up; return [{ page, params }]; }),
}));
act({ "sheet.away": (p) => (ASKS[p.page] ?? ASKS.settings)!.away() });

/**
 * What a call from here was for, and whether it's back: the machine of the session on screen or New session's, where
 * that's away; else (a machine's own settings, the list) any that is.
 */
function about(): [string, () => boolean] {
    const on = rowOf(app.activeId)?.machine ?? homeOn();
    // One a session is worked in over a connection of its own, which comes back a moment after the machine does.
    const back = () => reachable(on) && connOn(on) === "open";
    if (on !== undefined && !back()) return [on, back];
    const away = machineList().filter((m) => !m.removed && !m.old && !reachable(m.key)).map((m) => m.key);
    return [`any of ${away}`, () => away.some((key) => reachable(key))];
}
view("toasts", () => {
    // Refused for want of a connection: said until there is one again, to each machine it was said about (it's one
    // note, counted, however often it's said).
    let note: { id: number; count: number; waits: Map<string, () => boolean> } | undefined;
    createEffect(() => {
        const t = toasts.find((x) => x.message === "Not connected");
        if (!t) return void (note = undefined);
        if (note?.id !== t.id) note = { id: t.id, count: 0, waits: new Map() };
        if (t.count !== note.count) (note.count = t.count), note.waits.set(...untrack(about));
        // Each is read, so that any of them coming back is heard of.
        const back = [...note.waits.values()].map((b) => b());
        if (back.every(Boolean)) dismissToast(t.id);
    });
    return () => toasts.map((t) => ({ id: t.id, level: t.level, text: t.message, count: t.count > 1 ? t.count : undefined, busy: t.running || undefined, actions: [t.action, ...(t.additionalActions ?? [])].filter((a) => a !== undefined).map((a) => a.label) }));
});

/** The session the window is on: one the core opened itself (a fork, a new session's first message) is one Swift goes to. */
view("at", () => () => ({ id: app.activeId }));
