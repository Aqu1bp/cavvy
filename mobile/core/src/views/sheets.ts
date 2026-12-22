// What the window asks over whatever's on screen: its dialogs, each a page here, and its toasts. The window's own code
// opens them by setting a signal; this says which are up, so whatever asks on a Mac asks on the phone.

import { app, setTrustRequest, toasts, trustRequest } from "../../../../gui/src/state/app";
import { archiveRequest, askSideChat, setAskSideChat, commitRequest, contextCardOpen, folderPickerOpen, gitDialog, mcpOpen, modelPickerOpen, modePickerOpen, planDialog, rewindOpen, setArchiveRequest, setCommitRequest, setContextCardOpen, setFolderPickerOpen, setGitDialog, setMcpOpen, setModelPickerOpen, setModePickerOpen, setPlanDialog, setRewindOpen, setSettingsTab, settingsTab } from "../../../../gui/src/state/ui";
import { act } from "../act";
import { closeRun, runOpen } from "../compare";
import { view } from "../view";
import { setTerminalUp, terminalUp } from "./terminal";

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
    terminal: { up: () => terminalUp() && { ...terminalUp()! }, away: () => void setTerminalUp(undefined) },
    settings: { up: () => (settingsTab() ? { tab: settingsTab() } : undefined), away: () => void setSettingsTab(undefined) },
};

view("sheets", () => () => ({
    up: Object.entries(ASKS).flatMap(([name, a]) => { const p = a.up(); return p ? [{ page: name, params: p }] : []; }),
}));
act({ "sheet.away": (p) => ASKS[p.page]?.away() });

view("toasts", () => () =>
    toasts.map((t) => ({ id: t.id, level: t.level, text: t.message, count: t.count > 1 ? t.count : undefined, busy: t.running || undefined, actions: [t.action, ...(t.additionalActions ?? [])].filter((a) => a !== undefined).map((a) => a.label) })),
);

/** The session the window is on: one the core opened itself (a fork, a new session's first message) is one Swift goes to. */
view("at", () => () => ({ id: app.activeId }));
