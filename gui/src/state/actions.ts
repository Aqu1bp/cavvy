// What the user does, as calls to the server.

import { batch, createSignal } from "solid-js";
import { onAnother, adjacentSession, sidebarEntries, sidebarIds, SESSION_PAGE } from "../lib/session-order";
import { sidebarOrder, unselect } from "./sidebar";
import { sessionCount, sessionNames } from "../lib/rail-select";
import type { ArchiveResult, CliSessionInfo, EditorInfo, EffortLevel, FollowUpMode, GitCommitHead, Interaction, InteractionResponse, PermissionModeId, ProviderInfo } from "@shared/protocol";
import { RpcError, type Rpc } from "../lib/rpc";
import { UNDO_DELETE_MS } from "../lib/toasts";
import { copyText, machine } from "../lib/platform";
import { toWire, type Attachment } from "../lib/attachments";
import { activate, agentReady, app, awayMachine, awayUnopened, createSession, homeAt, type HomeAt, homeShownMode, homeCwdAfter, homeKey, asksOwnWorktree, setHomeDirect, setHomeMaking, homeHere, homeOn, homeOnMachine, machineFor, rpcFor, setHomeAwayMode, updateHomeSettings, revealBackground, dropHandle, forkMakingOf, forkSession, handleFor, importCliSession, markSeen, refreshModels, refreshProjects, refreshProviders, refreshSessions, refreshSettings, reportError, requestTrust, rpc, serversUi, setApp, toast } from "./app";
import type { ReviewScope } from "./changes";
import { refreshGitChanges } from "./changes";
import { basename, plural } from "../lib/format";
import { keepSentImages } from "./images";
import { prefs, setPrefs } from "./prefs";
import { freeRail, railOpen, requestComposerFocus, setAgentFocus, setArchiveRequest, setContextCardOpen, setFolderPickerOpen, setAskSideChat, setInspectorPane, setMcpOpen, setModePickerOpen, setModelPickerOpen, setRailOpen, review, setReview, setRewindOpen, setSettingsTab, setTerminalMax, shellLayout, splitActions, githubPage, lastGithubKind, setGithubPage, uncover, type GithubPlace } from "./ui";
import { clientAction, slashName } from "../lib/commands";
import { forkAnchor } from "../lib/fork";
import { backgroundOf, stopOutcome, stopTasks } from "../lib/background";
export { forkAnchor } from "../lib/fork";

export type { Attachment } from "../lib/attachments";

/** Back to the home screen to start a new session (optionally in another project). */
/**
 * `on`: the session or project heading it was asked from, when the machine that's on may not be the window's; by
 * default the session on screen's (a folder of another machine's names nothing on the window's own).
 */
export function newSession(cwd?: string, on: { machine?: string } | undefined = machineFor(app.activeId)) {
    if (onAnother(on, machine)) {
        // Home there, in this window, when one of its sessions is opened here (it's connected to); else the window goes there.
        if (cwd && homeOnMachine(on!.machine ?? "", cwd)) return void requestComposerFocus();
        return void serversUi().then((m) => m.switchMachine(on!.machine, undefined, cwd), reportError);
    }
    homeHere();
    // Another machine's session on screen but not opened here (connecting, or that machine unreachable): Home here, in
    // this computer's latest project, not in a folder of that machine's.
    if (!on && cwd === app.homeCwd && awayUnopened(app.activeId)) cwd = homeCwdAfter(app.activeId!);
    if (cwd) setApp("homeCwd", cwd);
    setApp("activeId", undefined);
    requestComposerFocus();
}

/** Home just changed machine: it's drawn where it ends up, nothing gliding or fading into place (home.css .home-jumped). */
export const [homeJumped, setHomeJumped] = createSignal(false);
/**
 * Home changes now, placed at once: what fades or rises into place (home.css) is where it was going, and nothing
 * glides, for a frame after too, so what it lays out then is placed as well.
 */
export function jump(change: () => void) {
    setHomeJumped(true);
    change();
    // Finished rather than turned off: one turned off starts again when it's turned back on.
    const placed = () => {
        for (const a of document.querySelector(".home")?.getAnimations({ subtree: true }) ?? []) {
            if (a instanceof CSSAnimation && a.effect?.getComputedTiming().endTime !== Infinity) a.finish();
        }
    };
    placed();
    requestAnimationFrame(() => {
        placed();
        requestAnimationFrame(() => setHomeJumped(false));
    });
}
/** The session on screen archived: Home, on the window's own machine. */
function toHome(id: string) {
    homeHere();
    batch(() => {
        setApp("homeCwd", homeCwdAfter(id));
        setApp("activeId", undefined);
    });
    requestComposerFocus();
}

/** Choose a folder in Cavvy's own panel (FolderPicker.tsx), in the desktop app too: never the system's. */
export function chooseFolder(o: { title?: string; action?: string; start?: string } = {}): Promise<string | undefined> {
    return new Promise((resolve) => setFolderPickerOpen({ then: resolve, ...o }));
}

/** Choose a project folder. */
/** `home`: for Home, on the machine it's on: another machine's from its own folders, not this computer's picker. */
export function chooseProject(home?: boolean): Promise<string | undefined> {
    return home && homeOn() !== undefined ? new Promise((then) => setFolderPickerOpen({ then, link: rpcFor(undefined) })) : chooseFolder();
}

/** Carry on with a Claude Code or Codex session in Cavvy: import it, or open the session that already holds it. */
export async function continueCliSession(cwd: string, s: CliSessionInfo): Promise<boolean> {
    try {
        if (s.cavvyId) {
            await activate(s.cavvyId);
            return true;
        }
        const h = await importCliSession(cwd, s.source, s.id);
        setApp("activeId", h.id);
        if (h.view.state.cwd) setApp("homeCwd", h.view.state.cwd);
        markSeen(h.id);
        void refreshSessions();
        return true;
    } catch (e) {
        if (e instanceof RpcError && e.code === "needs_trust") {
            // Imported over the window's own connection (importCliSession): trusted there.
            requestTrust(cwd, () => void continueCliSession(cwd, s), undefined, undefined, rpc);
            return false;
        }
        reportError(e);
        return false;
    }
}

/** `home`: from Home, on the machine it's on (another machine's, while it's there). */
export async function openProject(path: string, home?: boolean) {
    const on = home ? homeOn() : undefined;
    try {
        const info = await (on === undefined ? rpc : rpcFor(undefined)).call("projects.inspect", { path });
        if (!info.exists) return toast(`${path} isn't a folder`, "error");
        newSession(info.path, { machine: on === undefined ? machine : on || undefined });
        if (on === undefined) void refreshProjects();
    } catch (e) {
        reportError(e);
    }
}

/** The session's side chat, in the side panel (/btw); `text` asked there (it opens with it if there's none). */
export async function openSideChat(id: string, text?: string) {
    batch(() => {
        setReview(undefined);
        setInspectorPane("sidechat");
        setPrefs("panel", true);
        setAskSideChat(id);
    });
    if (text?.trim()) await rpcFor(id).call("session.sideChat", { id, text }).catch(reportError);
}

/** Put back the files a rewind restored (`undo` from its result; without it, the session's last restore). */
export async function undoRestore(sid: string, undo?: string): Promise<boolean> {
    try {
        const r = await rpcFor(sid).call("session.rewindUndo", { id: sid, ...(undo ? { undo } : {}) });
        refreshGitChanges();
        for (const f of r.failed) toast(`Couldn't put back ${f.path}: ${f.error}`, "error");
        if (r.restored.length) toast(`Put back ${plural(r.restored.length, "file")}`, "success");
    } catch (e) {
        // Nothing to undo, or a response running: a note, not an error to copy.
        toast(e instanceof Error ? e.message : String(e), "warn");
    }
    // A failure keeps the toast's Undo, to try again.
    return true;
}

/** Run a slash command the GUI handles itself. Returns false when it's the server's (or a prompt). */
function clientCommand(id: string | undefined, text: string): boolean {
    const c = clientAction(text);
    if (!c) return false;
    const args = c.args;
    switch (c.action) {
        case "model":
            setModelPickerOpen(true);
            return true;
        case "mode":
            setModePickerOpen(true);
            return true;
        case "new":
            newSession(app.homeCwd);
            return true;
        case "rewind":
            // `/rewind undo`: the session's last file restore put back, as the toast's Undo does, after the toast has gone too.
            if (id && args.trim() === "undo") void undoRestore(id);
            else if (id) setRewindOpen(true);
            return true;
        case "fork":
            if (id) void fork(id);
            return true;
        case "sidechat":
            // On Home, the server's: in the session made for it (send).
            if (id) void openSideChat(id, args);
            return Boolean(id);
        case "mcp":
            if (id) setMcpOpen({ focus: args.trim() || undefined });
            return true;
        case "settings":
            setSettingsTab("general");
            return true;
        case "plugins":
            setSettingsTab("plugins");
            return true;
        case "theme":
            setSettingsTab("appearance");
            return true;
        case "usage":
            setSettingsTab("usage");
            return true;
        case "context":
            if (id) setContextCardOpen(true);
            else setSettingsTab("usage");
            return true;
        case "rename":
            if (id && args.trim()) void rpc.call("session.rename", { id, title: args.trim() }).catch(reportError);
            return true;
        case "export":
            if (id) void exportSession(id);
            return true;
        case "tasks": {
            const [verb, task] = args.trim().split(/\s+/);
            if (verb === "restart" && id) {
                void rpc.call("session.restartCli", { id }).catch(reportError);
                return true;
            }
            if (verb === "stop" && id) {
                // By task id (task-1, bash_2, a CLI's own), as in the terminal, or every one still running.
                const listed = backgroundOf(handleFor(id)?.view.state);
                if (task && task !== "all" && !listed.some((t) => t.id === task && t.status === "running")) toast(`No running background task ${task}`, "error");
                else void stopBackground(id, task && task !== "all" ? [task] : undefined);
                return true;
            }
            openBackground(id);
            return true;
        }
    }
}

/** A new session with the conversation up to a turn (by default the latest finished one); the original stays as it is. */
export async function fork(id: string, at?: { index: number; text: string; turn: string }) {
    const turns = handleFor(id)?.view.turns ?? [];
    if (!at) {
        for (let i = turns.length - 1; i >= 0 && !at; i--) if (turns[i]!.status !== "running" && turns[i]!.prompt) at = forkAnchor(turns, i);
    }
    if (!at) return toast("Nothing to fork yet", "warn");
    try {
        const h = await forkSession(id, at);
        toast(`Forked into “${h.view.state.title ?? "a new session"}”`, "success");
    } catch (e) {
        reportError(e);
    }
}

/** Show a sub-agent's own view, or (with none) the session's lineage in the panel. */
export function openAgents(agentId?: string) {
    if (agentId) return void agentReady(agentId).then(() => setAgentFocus(agentId));
    setAgentFocus(undefined);
    setPrefs("panel", true);
}

/**
 * The GitHub page (docs/pull-requests.md), on a list or on one pull request or issue. For the folder given; else the
 * one the page is on already; else the session's in front, or Home's. With no list named, the one it was last on.
 */
export function openGithub(to: Partial<GithubPlace> = {}) {
    const open = githubPage();
    const h = handleFor(app.activeId);
    const cwd = to.cwd ?? open?.cwd ?? h?.view.state.cwd ?? app.homeCwd;
    if (!cwd) return void toast("Choose a project folder first", "warn");
    // The folder's machine: the session's it was asked from (GhWhere.sessionId), as the branch dialog's.
    const sessionId = to.cwd !== undefined ? to.sessionId : open ? open.sessionId : h?.id;
    const home = to.cwd !== undefined ? to.home : open ? open.home : !h;
    const same = open?.cwd === cwd && open.sessionId === sessionId;
    batch(() => {
        setSettingsTab(undefined);
        setGithubPage({
            cwd,
            ...(sessionId ? { sessionId } : home ? { home: true } : {}),
            kind: to.kind ?? lastGithubKind(),
            ...(to.number !== undefined ? { number: to.number } : {}),
            ...(to.tab ? { tab: to.tab } : {}),
            ...(to.create ? { create: true } : {}),
            ...(to.ask ? { ask: true } : {}),
            ...((to.repo ?? (same ? open?.repo : undefined)) ? { repo: to.repo ?? open!.repo } : {}),
        });
    });
}

/**
 * Open a session that needs you, from Needs you (the rail's pinned rows, the title
 * bar, Settings' top line): its conversation, where its request is. Settings closes,
 * and so does a sub-agent's view: opening the session already open (from Settings)
 * wouldn't change the active id, so nothing else would leave it.
 */
export function openWaiting(id: string) {
    // Settings can hide a reader whose restored width would cover the request.
    setReview(undefined);
    if (shellLayout().inspector.mode !== "dock") setPrefs("panel", false);
    uncover();
    setAgentFocus(undefined);
    setTerminalMax(false);
    setRailOpen(false);
    return activate(id);
}

/** The docked review pane, on a file and a view when given (else the view last used). */
/** `token`: the file's handle when its name was shown redacted (GitFileDiff.pathToken). */
export function openReview(path?: string, scope?: ReviewScope, turnId?: number, token?: string) {
    setReview({ path, scope, turnId, ...(path !== undefined && token ? { token } : {}) });
}

/**
 * The diff reader on another worktree of the session's repository: on its branch, or (`turnId`) on what that turn did
 * there; at `path` (relative to it), if given; `token` when its name was shown redacted.
 */
export function openWorktreeReview(worktree: string, path?: string, token?: string, turnId?: number) {
    setReview({ worktree, ...(turnId !== undefined ? { scope: "turn" as const, turnId } : {}), ...(path !== undefined ? { path, ...(token ? { token } : {}) } : {}) });
}

/** Stop a delegated task (or every one running); Task sub-agents stop with the turn. */
export async function stopAgent(sessionId: string, agentId?: string) {
    try {
        const { stopped } = await rpc.call("session.stopAgent", { id: sessionId, agentId });
        toast(stopped ? `Stopping ${stopped === 1 ? "the task" : `${stopped} tasks`}` : "Nothing was running");
    } catch (e) {
        reportError(e);
    }
}

/** Stop background tasks (the side panel, /tasks stop): these, or every one running. `left`: and what its commands left running. */
export async function stopBackground(sessionId: string, ids?: string[], left?: boolean) {
    try {
        const results = await stopTasks(rpc.call.bind(rpc) as never, sessionId, handleFor(sessionId)?.view.state, ids, left);
        const { message, level } = stopOutcome(results);
        toast(message, level);
    } catch (e) {
        reportError(e);
    }
}

/** The side panel, on the tab that lists what runs in the background. */
export const openBackground = revealBackground;

/** Clear the finished tasks from the side panel. */
export async function clearBackground(sessionId: string) {
    await rpc.call("session.clearBackground", { id: sessionId }).catch(reportError);
}

export async function exportSession(id: string) {
    try {
        const { markdown } = await rpc.call("session.export", { id });
        if (await copyText(markdown)) toast("Copied the conversation as Markdown", "success");
    } catch (e) {
        reportError(e);
    }
}

/**
 * Send from the composer: to the open session, or a new one in the home
 * screen's project. A /word that names no command isn't sent (false keeps it
 * in the box); the toast offers to send it as a message, and `sent` runs if it is.
 * `accepted` identifies the receiving session, including one just created from Home.
 */
export async function send(text: string, attachments: Attachment[] = [], opts: { literal?: boolean; /** What it does if a turn is running (default: the setting). */ followUp?: FollowUpMode; sent?: () => void; accepted?: (id: string) => void; to?: { id?: string; cwd?: string; at?: HomeAt; own?: boolean }; throwErrors?: boolean } = {}): Promise<boolean | "command"> {
    // Where it was typed, even if the user has moved on by the time the toast is clicked.
    let id = opts.to ? opts.to.id : app.activeId;
    const cwd = opts.to ? opts.to.cwd : app.homeCwd;
    // Home's machine as it is now: checked, made and trusted there, wherever the user goes meanwhile.
    // With the mode Home shows for its folder: the session starts in it.
    const at = opts.to ? opts.to.at : id ? undefined : { ...homeAt(), mode: homeShownMode() };
    // In a worktree of its own (Home's Branch choice), as it was when it was sent: once Home knows whether it can be.
    let own = opts.to?.own;
    let created = false;
    // Still on that Home (the same folder on the same machine): the session made from it is shown.
    const stillHome = () => app.activeId === undefined && app.homeCwd === cwd && homeOn() === at?.there?.on;
    if (!opts.literal && text.startsWith("/") && clientCommand(id, text)) return "command";
    const unknown = (name: string) => {
        const to = { id, cwd, at, own };
        // The toast stays, with its action, until the send succeeds.
        toast(`Unknown command /${name}`, "warn", { label: "Send as message", run: async () => {
            // A failure is shown once, in this toast, with its retry.
            if (!(await send(text, attachments, { literal: true, to, throwErrors: true, accepted: opts.accepted }))) return false;
            if (created && stillHome()) setApp("activeId", to.id);
            opts.sent?.();
        } });
        return false;
    };
    try {
        if (!id) {
            if (!cwd) {
                toast("Choose a project folder first", "warn");
                return false;
            }
            if (!opts.to) own = asksOwnWorktree(cwd, at?.there?.on);
            // Check before creating a session, so a typo on Home doesn't start one.
            const command = opts.literal ? undefined : slashName(text);
            const home = at ?? {};
            if (command) await (home.there?.link ?? rpc).call("commands.list", { cwd, command });
            const h = await createIn(cwd, home, own ? { about: text } : undefined);
            if (!h) return false;
            id = h.id;
            created = true;
            // The next session from Home is in a worktree of its own again, unless the folder is picked again.
            if (own === false) setHomeDirect(undefined);
        }
        const images = attachments.flatMap((a) => (a.kind === "image" ? [a] : []));
        // Hashed while the message uploads: done long before the turn asks (and if not, it asks the server as before).
        if (images.length) void keepSentImages(id, images);
        const wire = toWire(attachments);
        // To a fork still being made (it waits for it): if making it fails, the message goes back to where it was forked from.
        const forkOf = forkMakingOf(id);
        try {
            await rpc.call("session.send", { id, text, ...wire, literal: opts.literal || undefined, ...(opts.followUp ? { mode: opts.followUp } : {}) });
        } catch (e) {
            const back = forkOf && !handleFor(id) ? handleFor(forkOf) : undefined;
            if (!back) throw e;
            back.addDraft({ text, ...wire });
            return false;
        }
        opts.accepted?.(id);
        // /btw from Home (the one client command that gets this far): asked in the new session's side chat, shown.
        if (created && !opts.literal && clientAction(text)) void openSideChat(id);
        // A final server refusal leaves the original Home composer and its draft in place.
        if (created && stillHome()) setApp("activeId", id);
        return true;
    } catch (e) {
        if (e instanceof RpcError && e.code === "unknown_command") return unknown(slashName(text) ?? text);
        // The folder must be trusted first: the message stays in the box until it is.
        if (e instanceof RpcError && e.code === "needs_trust" && e.folder) {
            requestTrust(e.folder, requestComposerFocus, "agent", agentTrustReason(e.message), rpcFor(id), awayMachine(id));
            return false;
        }
        if (opts.throwErrors) throw e;
        reportError(e);
        return false;
    }
}

/** What the trust dialog says of it: the server's reason without the terminal's /trust. */
function agentTrustReason(message: string): string {
    return message.replace(/\s*\(\/trust\)/, "");
}

async function createIn(cwd: string, at: HomeAt, own?: { about: string }) {
    const link = at.there?.link ?? rpc;
    if (own) setHomeMaking(true);
    try {
        return await createSession(cwd, at, own);
    } catch (e) {
        if (e instanceof RpcError && e.code === "needs_trust") {
            // The message stays in the input box; send it again once the folder is trusted (the one that needs it: the
            // repository's main checkout, say, for the Git configuration a new worktree's checkout runs).
            // Named (Git's configuration): only trusting it lets Git go on, so not offered to ignore, as activate() asks.
            requestTrust(e.folder ?? cwd, requestComposerFocus, e.folder ? "agent" : undefined, e.folder ? agentTrustReason(e.message) : undefined, link, at.there?.on);
            return undefined;
        }
        // The message stays in the box too: sent again, it goes to the folder itself if that's picked.
        if (own && e instanceof RpcError && e.code === "worktree_failed") {
            const key = homeKey(cwd, at.there?.on);
            toast(e.message, "error", { label: `Work in ${basename(cwd)} instead`, run: () => void setHomeDirect(key) });
            return undefined;
        }
        throw e;
    } finally {
        if (own) setHomeMaking(false);
    }
}

/** `link`: the folder's machine, when the request said (requestTrust); else Home's folder on its machine, or the window's. */
export async function trustAndContinue(path: string, trust: boolean, link?: Rpc) {
    await (link ?? (path === app.homeCwd && !app.activeId ? rpcFor(undefined) : rpc)).call("projects.trust", { path, trust });
    void refreshProjects();
}

export function interrupt(id = app.activeId) {
    if (id) void rpc.call("session.interrupt", { id }).catch(reportError);
}

/**
 * In a window on a server (lib/lent.ts, there before the window connects): what this computer asks before it does
 * something for a session there (`asks`, with the id of its own session for it), and where that's answered (`rpc`).
 */
export const far: { rpc?: (id: string) => Rpc | undefined; asks?: (session: string) => { id: string; items: Interaction[] } | undefined } = {};

/** Whether the answer was taken. */
export function respond(id: string, interactionId: string, response: InteractionResponse): Promise<boolean> {
    return (far.rpc?.(id) ?? rpc).call("session.respond", { id, interactionId, response }).then(
        () => true,
        (e) => {
            reportError(e);
            return false;
        },
    );
}

/** `id`: the session it's for (the one shown, or Home's when none); a side chat's isn't kept as the default (`persist`). */
export async function setModel(ref: string, id = app.activeId, persist = true) {
    const st = id ? handleFor(id)?.view.state : undefined;
    // An idle compaction stops for a model switch.
    if (st?.busy && !st.activity?.idle) {
        toast("Switch models after this reply", "warn");
        return;
    }
    try {
        if (id) await rpc.call("session.setModel", { id, ref, persist });
        else if (!(await updateHomeSettings({ model: ref }))) {
            await rpc.call("settings.update", { patch: { model: ref } });
            setApp("settings", "model", ref);
        }
    } catch (e) {
        reportError(e);
    }
}

export async function setAccount(provider: string, accountId: string, id = app.activeId) {
    try {
        // A session's call goes to its machine by its id; Home's default is its machine's (rpcFor), not always this window's.
        if (id) await rpc.call("session.setAccount", { id, provider, accountId });
        else await rpcFor(undefined).call("accounts.setDefault", { provider, id: accountId });
        // Another machine says when its default changed (models.changed): its list is asked for again then.
        if (awayMachine(id) === undefined) await refreshProviders();
    } catch (e) { reportError(e); }
}

export async function setMode(mode: PermissionModeId, id = app.activeId) {
    if (!id) {
        // For the sessions started from the home screen (the saved default is in Settings).
        if (!setHomeAwayMode(mode)) setApp("homeMode", mode);
        return;
    }
    // Shown at once, so pressing shift+tab twice quickly moves two steps; put back if the server refuses.
    const h = handleFor(id);
    const prev = h?.view.state.mode;
    h?.set("state", "mode", mode);
    await rpc.call("session.setMode", { id, mode }).catch((e) => {
        if (prev) h?.set("state", "mode", prev);
        reportError(e);
    });
}

export async function setFastMode(enabled: boolean, id = app.activeId) {
    try {
        if (id) await rpc.call("session.setFastMode", { id, enabled });
        else if (!(await updateHomeSettings({ fastMode: enabled }))) {
            const settings = await rpc.call("settings.update", { patch: { fastMode: enabled } });
            setApp("settings", settings);
        }
    } catch (e) { reportError(e); }
}

/** Whether the server took it (a failure is reported here). */
export async function setEffort(effort: EffortLevel, id = app.activeId): Promise<boolean> {
    const failed = (e: unknown) => {
        reportError(e);
        return false;
    };
    if (id) return rpc.call("session.setEffort", { id, effort }).then(() => true, failed);
    const there = updateHomeSettings({ effort });
    if (there) return there.then(() => true, failed);
    const ok = await rpc.call("settings.update", { patch: { effort } }).then(() => true, failed);
    if (ok) setApp("settings", "effort", effort);
    return ok;
}

export async function rename(id: string, title: string) {
    if (title.trim()) await rpc.call("session.rename", { id, title: title.trim() }).catch(reportError);
}

/**
 * A flag the list places sessions by (settled, pinned), set here at once and the rail let go for it: the row moves with
 * the click, not after the server's answer and the pointer leaving the list. What it returns puts back the ones the
 * server refused.
 */
function flagAtOnce(ids: readonly string[], key: "settled" | "pinned", on: boolean): (failed: readonly string[]) => void {
    const was = new Map(app.sessions.filter((s) => ids.includes(s.id)).map((s) => [s.id, Boolean(s[key])] as const));
    batch(() => {
        freeRail();
        setApp("sessions", (s) => was.has(s.id), key, on);
    });
    return (failed) => {
        const back = failed.filter((id) => was.has(id));
        if (!back.length) return;
        batch(() => {
            freeRail();
            for (const id of back) setApp("sessions", (s) => s.id === id, key, was.get(id)!);
        });
    };
}

export async function pin(id: string, pinned: boolean) {
    const back = flagAtOnce([id], "pinned", pinned);
    await rpc.call("session.pin", { id, pinned }).catch((e) => {
        back([id]);
        reportError(e);
    });
}

/** Set aside (or back in play). Sending to it puts it back too. Whether it was done. */
export async function settle(id: string, settled: boolean): Promise<boolean> {
    const back = flagAtOnce([id], "settled", settled);
    try {
        await rpc.call("session.settle", { id, settled });
    } catch (e) {
        back([id]);
        reportError(e);
        return false;
    }
    if (settled) {
        toast("Session settled", "info", {
            label: "Undo",
            // A failure throws, so the toast keeps its Undo to try again.
            run: async () => {
                const again = flagAtOnce([id], "settled", false);
                await rpc.call("session.settle", { id, settled: false }).catch((e) => {
                    again([id]);
                    throw e;
                });
            },
        });
    }
    return true;
}

/** At once, without asking: the server moves its files to the trash, and the toast's Undo puts them back. Whether it was done. */
export async function deleteSession(id: string): Promise<boolean> {
    let r: Awaited<ReturnType<typeof rpc.call<"session.delete">>>;
    try {
        r = await rpc.call("session.delete", { id });
    } catch (e) {
        reportError(e);
        return false;
    }
    // Never saved: nothing for Undo to bring back.
    if (r?.unsaved) {
        toast("Session deleted", "info");
        return true;
    }
    toast(
        "Session deleted",
        "info",
        {
            label: "Undo",
            run: async () => {
                await rpc.call("session.restore", { id });
            },
        },
        UNDO_DELETE_MS,
    );
    return true;
}

// ---------------------------------------------------------------------------
// Several sessions at once (picked in the rail): each goes the way a single one
// does, with one toast and one Undo for all of them. Those that fail are named
// in a second toast and stay selected.

const summaryOf = (id: string) => app.sessions.find((s) => s.id === id) ?? app.archived.find((s) => s.id === id);
const titleOf = (id: string) => summaryOf(id)?.title ?? handleFor(id)?.view.state.title ?? "Untitled";
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Each id through `one`, a few at a time: those done and those that failed (both in the order given), and the first failure. */
async function eachSession(ids: readonly string[], one: (id: string) => Promise<unknown>) {
    const done = new Set<string>();
    const failed = new Set<string>();
    let error: unknown;
    let next = 0;
    const worker = async () => {
        while (next < ids.length) {
            const id = ids[next++]!;
            try {
                await one(id);
                done.add(id);
            } catch (e) {
                failed.add(id);
                error ??= e;
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, worker));
    return { done: ids.filter((id) => done.has(id)), failed: ids.filter((id) => failed.has(id)), error };
}

async function bulk(ids: readonly string[], o: {
    /** "Couldn't <verb> “A” and “B”: …" */
    verb: string;
    /** "5 sessions <did>"; none: no toast when it worked. */
    did?: string;
    one: (id: string) => Promise<unknown>;
    undo?: (id: string) => Promise<unknown>;
    ms?: number;
    /** With the ones done, before the toast. */
    after?: (done: readonly string[]) => void;
}): Promise<string[]> {
    // Taken now: a deleted session's summary is gone by the time its Undo runs.
    const titles = new Map(ids.map((id) => [id, titleOf(id)]));
    const names = (list: readonly string[]) => sessionNames(list.map((id) => titles.get(id)!));
    const r = await eachSession(ids, o.one);
    unselect(r.done);
    if (r.done.length) {
        o.after?.(r.done);
        let left = r.done;
        const undo = o.undo;
        if (o.did)
            toast(`${sessionCount(r.done.length)} ${o.did}`, "info", undo ? {
                label: "Undo",
                // A retry brings back only those still missing.
                run: async () => {
                    const back = await eachSession(left, undo);
                    left = back.failed;
                    if (left.length) throw new Error(`${names(left)} couldn't be brought back: ${errorText(back.error)}`);
                },
            } : undefined, o.ms);
    }
    if (r.failed.length) toast(`Couldn't ${o.verb} ${names(r.failed)}: ${errorText(r.error)}`, "error");
    return r.failed;
}

/** Settle several (or bring them back into play). The ids that failed. */
export async function settleSessions(ids: readonly string[], settled: boolean): Promise<string[]> {
    if (ids.length === 1) return (await settle(ids[0]!, settled)) ? (unselect(ids), []) : [...ids];
    const back = flagAtOnce(ids, "settled", settled);
    const failed = await bulk(ids, {
        verb: settled ? "settle" : "bring back",
        did: settled ? "settled" : undefined,
        one: (id) => rpc.call("session.settle", { id, settled }),
        undo: settled
            ? (id) => {
                  const again = flagAtOnce([id], "settled", false);
                  return rpc.call("session.settle", { id, settled: false }).catch((e) => {
                      again([id]);
                      throw e;
                  });
              }
            : undefined,
    });
    back(failed);
    return failed;
}

/**
 * Archive several (or restore them). One alone goes the usual way (asking about
 * its worktree); several are archived only, keeping their worktrees, as that
 * question's default does. The ids that failed.
 */
export async function archiveSessions(ids: readonly string[], archived: boolean): Promise<string[]> {
    if (ids.length === 1) {
        if ((await archive(ids[0]!, archived)) === false) return [...ids];
        unselect(ids);
        return [];
    }
    return bulk(ids, {
        verb: archived ? "archive" : "restore",
        did: archived ? "archived" : "restored",
        one: (id) => rpc.call("session.archive", { id, archived }),
        undo: archived ? (id) => rpc.call("session.archive", { id, archived: false }) : undefined,
        // As for one: the open session, archived, leaves the screen for Home.
        after: (done) => {
            if (!archived) return;
            // In a split, those of its two archived close their panes; the one in view alone goes to Home.
            for (const id of done) splitActions.leave?.(id);
            if (app.activeId && done.includes(app.activeId)) toHome(app.activeId);
        },
    });
}

/** One or several to the trash at once, one Undo for all. The ids that failed. */
export async function deleteSessions(ids: readonly string[]): Promise<string[]> {
    if (!ids.length) return [];
    if (ids.length === 1) return (await deleteSession(ids[0]!)) ? (unselect(ids), []) : [...ids];
    return bulk(ids, {
        verb: "delete",
        did: "deleted",
        one: (id) => rpc.call("session.delete", { id }),
        undo: (id) => rpc.call("session.restore", { id }),
        ms: UNDO_DELETE_MS,
    });
}

/** Only the commit dialog's explicit Commit click calls this. Errors stay in the dialog. */
/** `pathTokens`: files whose names were shown redacted (GitFileDiff.pathToken), beside `paths`. */
/** `newBranch`: commit on a new branch made where HEAD is, and switch to it. */
export async function gitCommit(id: string, paths: string[], message: string, expectedHead?: GitCommitHead, pathTokens: string[] = [], newBranch?: string) {
    try {
        const result = await rpc.call("session.gitCommit", { id, paths, message, expectedHead, newBranch, ...(pathTokens.length ? { pathTokens } : {}) });
        toast(`Committed ${result.hash.slice(0, 7)}${newBranch ? ` to ${result.branch}` : ""}`, "success");
        return result;
    } finally {
        // Failed hooks can still edit working files; a post-publication error
        // also needs a fresh view even though the dialog stays open.
        refreshGitChanges();
    }
}

export function gitCommitMessage(id: string, paths: string[], pathTokens: string[] = []) {
    return rpc.call("session.gitCommitMessage", { id, paths, ...(pathTokens.length ? { pathTokens } : {}) });
}

/**
 * Archive (or restore) a session. One working in a managed worktree asks first
 * whether to remove the worktree too (ArchiveDialog); any other archives at once.
 */
export async function archive(id: string, archived: boolean) {
    if (archived) {
        // Can't ask (an older server, say): archived as before, keeping everything.
        const offer = await rpc.call("session.archiveOffer", { id }).catch(() => undefined);
        if (offer?.worktree) {
            const row = [...app.sessions, ...app.archived].find((s) => s.id === id);
            // On another machine: removing a worktree asks about folders there, which a window on that machine does.
            // From here it's kept, and said to be.
            const away = awayMachine(id);
            if ((row && row.machine !== machine) || away !== undefined) return setArchived(id, archived, `Archived. Its worktree stays on ${(row ? row.machine : away) || "this computer"}.`);
            const title = row?.title ?? handleFor(id)?.view.state.title ?? "this session";
            // Nothing in it to lose: removed with it, without asking. Anything changed since it was looked at: asked.
            if (offer.unused && offer.removable) {
                const r = await rpc.call("session.archive", { id, archived: true, removeWorktree: true, unused: true }).catch((e) => (e instanceof RpcError && e.code === "not_unused" ? undefined : (reportError(e), null)));
                if (r === null) return false;
                if (r?.archived) return archivedWithWorktree(id, r);
                // Changed since: asked, with what's in it now.
                const now = await rpc.call("session.archiveOffer", { id }).catch(() => offer);
                if (!now.worktree) return setArchived(id, archived);
                setArchiveRequest({ id, title, offer: now });
                return;
            }
            setArchiveRequest({ id, title, offer });
            return;
        }
    }
    return setArchived(id, archived);
}

/** Undo brings the session back. A worktree removed with nothing in it is made again as the session opens (the server's putBackWorktree); one removed with the user's go-ahead stays removed. */
export async function setArchived(id: string, archived: boolean, said = "Session archived") {
    try {
        await rpc.call("session.archive", { id, archived });
    } catch (e) {
        reportError(e);
        return false;
    }
    if (archived && !splitActions.leave?.(id) && app.activeId === id) toHome(id);
    toast(
        archived ? said : "Session restored",
        "info",
        archived
            ? {
                  label: "Undo",
                  run: async () => {
                      await rpc.call("session.archive", { id, archived: false });
                  },
              }
            : undefined,
    );
    return true;
}

/** Archived from ArchiveDialog: the worktree removed, or kept and why. */
export function archivedWithWorktree(id: string, r: Extract<ArchiveResult, { archived: true }>) {
    // The server closed it to remove the worktree: opening it again (after Undo) starts over.
    if (r.closed) dropHandle(id);
    const gone = r.removed && r.worktree;
    const inside = (p: string | undefined) => Boolean(gone && p && (p === r.worktree || p.startsWith(`${r.worktree}/`)));
    if (inside(app.homeCwd) && r.main) setApp("homeCwd", r.main);
    if (!splitActions.leave?.(id) && app.activeId === id) toHome(id);
    toast(
        r.removed ? "Session archived; worktree removed" : `Session archived; worktree kept: ${r.kept ?? "it couldn't be removed."}`,
        r.removed ? "success" : "info",
        {
            label: "Undo",
            run: async () => {
                await rpc.call("session.archive", { id, archived: false });
            },
        },
    );
}

/** The side panel's button and key. The diff reader is one of the panel's views: closing the panel closes it too. */
export function togglePanel() {
    if (review()) return batch(() => (setReview(undefined), setPrefs("panel", false)));
    // Held open by the other session's diff reader (state/split.ts): closing it closes that too.
    if (!prefs.panel && splitActions.closeBesideReader?.()) return;
    setPrefs("panel", !prefs.panel);
}

export function toggleSidebar() {
    // Narrow windows: the rail is a drawer over the sheet, opened for the moment.
    if (shellLayout().railMode === "overlay") return void setRailOpen(!railOpen());
    setPrefs("sidebar", !prefs.sidebar);
}

/** Go to the next/previous session in the sidebar's order. */
export function cycleSession(dir: 1 | -1) {
    const ids = sidebarOrder() ?? sidebarIds(sidebarEntries(app.sessions, app.archived, {
        activeId: app.activeId, groupBy: prefs.groupBy, archived: false,
        settledOpen: prefs.settledOpen, cards: SESSION_PAGE, settled: SESSION_PAGE, archive: SESSION_PAGE,
    }));
    const next = adjacentSession(ids, app.activeId, dir);
    if (next) void activate(next);
}

export function activeHandle() {
    return handleFor(app.activeId);
}

/**
 * Use the user's own plan through their installed Claude Code or Codex. The
 * CLI is asked whether it's signed in; signing in is the CLI's own business.
 */
/**
 * Turns on a CLI the user is signed in to. True once it's connected. `failed`: where a failure to connect goes, when
 * something on screen shows it (Settings' provider row) rather than an error card.
 */
export async function connectCli(pr: ProviderInfo, failed: (e: unknown) => void = reportError): Promise<boolean> {
    let r: Awaited<ReturnType<typeof rpc.call<"providers.connectCli">>>;
    try {
        r = await rpc.call("providers.connectCli", { provider: pr.id });
    } catch (e) {
        failed(e);
        return false;
    }
    // "Using your Claude subscription", under 8 words: which account it's signed in to shows in Settings → Providers.
    toast(`Using your ${pr.agentCli?.plan ?? pr.name}`, "success");
    if (r.warning) toast(r.warning, "warn");
    await Promise.all([refreshProviders(), refreshModels(), refreshSettings()]).catch(reportError);
    return true;
}

// ---------------------------------------------------------------------------
// Open in editor (on the server's machine)

const [editors, setEditors] = createSignal<EditorInfo[]>([]);
export { editors };

/** The editors Cavvy knows, and which of them this machine has; also brings the chosen one up to date. */
export async function refreshEditors() {
    try {
        const r = await rpc.call("editors.list", {});
        setEditors(r.editors);
        setApp("settings", "editor", r.selected);
    } catch (e) {
        reportError(e);
    }
}

/** The chosen editor's name, when there is one. */
export function editorName(): string | undefined {
    const id = app.settings.editor;
    return id ? (editors().find((e) => e.id === id)?.name ?? undefined) : undefined;
}

/**
 * Open a file at a line (or, with `folder`, a project) in the editor chosen in
 * Settings. The server resolves `path` against the session's folder and opens
 * only what's inside its folders.
 */
/** `gitToken`: a file a Git listing showed redacted (GitFileDiff.pathToken): the server opens it, `path` unused. `editor`: "finder" reveals it. */
/** `cwd`: a folder open in Cavvy (a terminal's) the path is in, instead of a session's. */
export async function openInEditor(path: string, line?: number, o: { col?: number; folder?: boolean; sessionId?: string; cwd?: string; gitToken?: string; editor?: string } = {}) {
    const sessionId = o.sessionId ?? app.activeId;
    if (!sessionId && !o.cwd) return;
    try {
        await rpc.call("fs.open", { ...(o.cwd ? { cwd: o.cwd } : { sessionId }), ...(o.gitToken !== undefined ? { gitToken: o.gitToken } : { path }), line, col: o.col, folder: o.folder, ...(o.editor ? { editor: o.editor } : {}) });
    } catch (e) {
        const code = e instanceof RpcError ? e.code : undefined;
        if (code === "no_editor" || code === "not_installed")
            return toast(code === "no_editor" ? "No editor chosen" : (e as Error).message, "warn", {
                label: "Settings",
                run: () => {
                    setSettingsTab("general");
                },
            });
        reportError(e);
    }
}

export { refreshSessions };
