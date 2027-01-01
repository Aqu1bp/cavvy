// What the window asks over whatever's on screen: its dialogs, each a page here, and its toasts. The window's own code
// opens them by setting a signal; this says which are up, so whatever asks on a Mac asks on the phone.

import { createEffect, createRoot, createSignal, on, onCleanup } from "solid-js";
import { app, backgroundAsked, dismissToast, homeOn, machineOf, setTrustRequest, toasts, trustRequest } from "../../../../gui/src/state/app";
import { archiveRequest, askSideChat, setAskSideChat, commitRequest, contextCardOpen, folderPickerOpen, gitDialog, mcpOpen, modelPickerOpen, modePickerOpen, planDialog, rewindOpen, setArchiveRequest, setCommitRequest, setContextCardOpen, setFolderPickerOpen, setGitDialog, setMcpOpen, setModelPickerOpen, setModePickerOpen, setPlanDialog, setRewindOpen, setSettingsTab, settingsTab } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { cloneUp, putCloneAway } from "../clone";
import { machineList } from "../hub";
import { closeRun, runOpen } from "../compare";
import { view } from "../view";
import { setTerminalUp, terminalUp } from "./terminal";

/** The session whose background work was asked for (/tasks). */
const [workOf, setWorkOf] = createSignal<string>();
createRoot(() => createEffect(on(backgroundAsked, () => void setWorkOf(app.activeId), { defer: true })));

/** Each: whether it's up, with what, and how it's put away. In the order they'd cover each other. */
const ASKS: Record<string, { up: () => Record<string, unknown> | undefined; away: () => void }> = {
    trust: { up: () => trustRequest() && {}, away: () => void setTrustRequest(undefined) },
    folder: { up: () => folderPickerOpen() && {}, away: () => { const r = folderPickerOpen(); setFolderPickerOpen(undefined); r?.then(undefined); } },
    clone: { up: () => (cloneUp() === undefined ? undefined : { seq: cloneUp() }), away: putCloneAway },
    run: { up: () => (runOpen() ? {} : undefined), away: closeRun },
    archive: { up: () => archiveRequest() && { seq: archiveRequest()!.seq }, away: () => void setArchiveRequest(undefined) },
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
act({
    "sheet.away": (p) => {
        const ask = ASKS[p.page] ?? ASKS.settings!;
        // A dismissal can reach the core after the same page has opened again.
        if (ask.up()?.seq === p.seq) ask.away();
    },
});

view("toasts", () => {
    // For want of a connection: that answers a tap, and goes. The screen's title says when it's back.
    for (const [said, ms] of [["Not connected", 4000], ["Disconnected from Cavvy server", 8000]] as const)
        createEffect(() => {
            const t = toasts.find((x) => x.message === said);
            // Said again: from then.
            if (!t || !t.count) return;
            const timer = setTimeout(() => dismissToast(t.id), ms);
            onCleanup(() => clearTimeout(timer));
        });
    return () => toasts.map((t) => ({ id: t.id, level: t.level, text: t.message, count: t.count > 1 ? t.count : undefined, busy: t.running || undefined, actions: [t.action, ...(t.additionalActions ?? [])].filter((a) => a !== undefined).map((a) => a.label) }));
});

/** The session the window is on: one the core opened itself (a fork, a new session's first message) is one Swift goes to. */
view("at", () => () => ({ id: app.activeId }));
