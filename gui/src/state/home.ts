import { createSignal } from "solid-js";
import { reconcile } from "solid-js/store";
import type { PermissionModeId } from "@shared/protocol";
import type { Rpc } from "../lib/rpc";
import { prefs, setPrefs } from "./prefs";
import { projectFolder } from "../lib/home-project";
import { setupUi, rpc, away, awayOn, setAwayCount, homeAway, homeOn, app, setApp, type SessionHandle } from "./app";
import { toasts, isError, toast, dismissToast } from "./toasts";
import { adopt } from "./handles";
import { homeModeOf } from "./machines";

/** Where a session made from Home now would be made: its machine's connection and mode (`there` unset: this window's). */
export type HomeAt = { there?: { on: string; link: Rpc }; mode?: PermissionModeId };
export function homeAt(): HomeAt {
    const h = homeOn() !== undefined ? homeAway() : undefined;
    return { there: h && { on: h.on, link: h.link }, mode: homeModeOf() };
}

/**
 * Home's folder, on its machine, that the user picked in the Branch menu to work in as it is: the next session there
 * gets no worktree of its own. A key (homeKey), so the same path on another machine isn't it.
 */
export const [homeDirect, setHomeDirect] = createSignal<string>();
/** The branch (its full name) picked on Home for the next session's own worktree to start from, by folder and machine (homeKey). */
const [homeStarts, setHomeStarts] = createSignal<Readonly<Record<string, string>>>({});
/** The one picked for `cwd` on `on`; none: what its server starts one from. */
export const startPicked = (cwd: string | undefined, on: string | undefined) => (cwd ? homeStarts()[homeKey(cwd, on)] : undefined);
export function pickStart(cwd: string, on: string | undefined, ref?: string) {
    const key = homeKey(cwd, on);
    const { [key]: _, ...rest } = homeStarts();
    setHomeStarts(ref ? { ...rest, [key]: ref } : rest);
    // What was said of the one picked before (startGone) is dealt with. Said of another folder's too, it's one card.
    const said = goneSaid.get(key);
    goneSaid.delete(key);
    if (said && ![...goneSaid.values()].includes(said)) for (const t of toasts.filter((t) => isError(t) && t.message === said)) dismissToast(t.id);
}
const goneSaid = new Map<string, string>();
/** The branch picked is gone, as its server says: a card, until another is picked for that folder. */
export function startGone(cwd: string, on: string | undefined, message: string) {
    goneSaid.set(homeKey(cwd, on), message);
    toast(message, "error");
}
/**
 * A session was made from `cwd` on `on`, as `sent`: the next one from Home is in a worktree of its own again, from the
 * usual place, unless something else was picked meanwhile.
 */
export function clearHomeChoice(cwd: string, on: string | undefined, sent: { own?: boolean; start?: string }) {
    if (sent.own === false && homeDirect() === homeKey(cwd, on)) setHomeDirect(undefined);
    if (startPicked(cwd, on) === sent.start) pickStart(cwd, on);
}
/**
 * Home's folder, on its machine (homeKey), as Home last inspected it: whether its server offers a new session there a
 * worktree of its own, what one starts from when that isn't the folder's commit, the mode one starts in with none
 * picked, and the project a worktree belongs to (an older one says none of them).
 */
export const [homeInspected, setHomeInspected] = createSignal<{ key: string; own: boolean; from?: string; mode?: PermissionModeId; project?: string }>();
/** A worktree of its own being made for the session sent from Home. */
export const [homeMaking, setHomeMaking] = createSignal(false);
/** The window's own machine (undefined) isn't this computer in a window on a server (""): one's mode isn't shown for the other's folder. */
export const homeKey = (path: string, on: string | undefined) => `${on === undefined ? "" : `@${on}`}\n${path}`;
/** What Home last inspected, if it's `cwd` on `on`. */
const inspectedAt = (cwd: string | undefined, on: string | undefined) => {
    const i = homeInspected();
    return cwd && i?.key === homeKey(cwd, on) ? i : undefined;
};
/** Home's folder offers its next session a worktree of its own. */
export const homeOwnOffered = () => Boolean(inspectedAt(app.homeCwd, homeOn())?.own);
/** The project Home's folder is in: the folder, or the main checkout it's a worktree of. */
export const homeProject = () => app.homeCwd && projectFolder(app.homeCwd, inspectedAt(app.homeCwd, homeOn())?.project);
/** The mode a session sent from Home starts in with none picked, as its server said of the folder: the project's own default counts there. */
export const homeStartMode = () => inspectedAt(app.homeCwd, homeOn())?.mode;
/**
 * The mode Home's composer names: the one picked there, else its folder's. A message sent from Home asks for it
 * (actions.ts send), as a Compare run does, so the session starts in what was shown whatever has changed since.
 * Neither (the folder not heard of yet, or an older server): the composer names the settings' default and the send
 * asks for none, as before, so the machine's own default decides.
 */
export const homeShownMode = () => homeModeOf() ?? homeStartMode();
/**
 * A session sent from `cwd` on `on` asks for a worktree of its own unless the user picked the folder itself, or none was
 * offered when Home looked (a repository with no commits yet, say): it works where Home says. In a folder not inspected
 * yet it asks, and its server makes one where it can (an older one ignores the ask).
 */
export const asksOwnWorktree = (cwd: string, on: string | undefined) => homeDirect() !== homeKey(cwd, on) && inspectedAt(cwd, on)?.own !== false;
/** A session sent from Home gets a worktree of its own: offered, and the user hasn't picked the folder itself. */
export const homeOwnWorktree = () => homeOwnOffered() && asksOwnWorktree(app.homeCwd!, homeOn());
/** The branch (its full name) Home says a worktree of its own starts from, when it isn't the folder's commit: a Compare run's start there too. */
export function homeStartsFrom(): string | undefined {
    if (!homeOwnWorktree()) return undefined;
    const usual = inspectedAt(app.homeCwd, homeOn())?.from;
    return startPicked(app.homeCwd, homeOn()) ?? (usual && `refs/remotes/${usual}`);
}

/**
 * Make a session in `cwd`, on Home's machine as it was when `at` was taken (the user may have moved on since).
 * `own`: in a worktree of its own there, named from what it's about (its first message), from the branch `from`.
 * `project`: the project it's listed under, when `cwd` is a pull request's worktree.
 */
export async function createSession(cwd: string, at: HomeAt = homeAt(), own?: { about: string; from?: string }, project?: string): Promise<SessionHandle> {
    // From Home on another machine: made there, and opened here as one of its sessions is.
    const { there, mode } = at;
    const before = prefs.effortBefore.new;
    const snap = await (there ? there.link : rpc).call("session.create", { cwd, mode, ...(own ? { worktree: own } : {}), project });
    if (there) {
        away.set(snap.state.id, there.link);
        awayOn.set(snap.state.id, there.on);
        setAwayCount((n) => n + 1);
    }
    // Begun with persistent on: turned off in it, it's at the level new ones had until then.
    if (snap.state.effort === "persistent") setPrefs("effortBefore", snap.state.id, before);
    return adopt(snap);
}

export async function refreshProjects() {
    const projects = await rpc.call("projects.recent", {});
    setApp("projects", reconcile(projects, { key: "path" }));
    if (!app.homeCwd) {
        const start = app.hello?.startCwd ?? projects[0]?.path ?? (await setupUi().then((m) => m.firstFolder()).catch(() => undefined));
        setApp("homeCwd", start);
    }
    setApp("projectsLoaded", true);
}
