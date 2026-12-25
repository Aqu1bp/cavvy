// Archiving a session along with the worktree Cavvy made for it: whether that can go, and making it again when the session is opened.
import { readMarker } from "../git/worktrees";
import { isTrusted, trustIsOwn } from "../config/trust";
import { unreadableSettings, settingsPath, worktreeSettings, loadSettings } from "../config/settings";
import type { WorktreeInfo, ArchiveOffer, ArchiveResult } from "./protocol";
import { findSessionAnywhere, sessionFolder, listAllSessions, heldSessionFolders } from "../agent/session-list";
import { sessionHolder } from "../agent/session-lock";
import { restoreWorktree, unpushedReason, managedWorktreeOf, type WorktreeMarker, worktreeWork, isPristine, type Removal, planRemoval, ignoredWaiting, deleteBranchAtBase } from "../git/worktrees";
import { RpcError } from "../util/rpc-error";
import { madeWorktrees, type MadeWorktree } from "../agent/worktree-owners";
import { within, isDir } from "./rpc/args";
import { readStore, updateStore } from "./gui-store";
import type { EngineClient, EngineOptions } from "./engine";
import type { SessionStanding } from "./session-standing";
import type { SessionSummary } from "./protocol/session-list";
import type { RemoveWorktreeResult } from "./protocol/projects";
import type { Runtime } from "./runtime";

/** What it needs of the engine. */
export interface SessionArchiveHost {
    readonly clients: Set<EngineClient>;
    readonly closingIn: Map<string, string[]>;
    readonly flags: Pick<SessionStanding, "setFlag">;
    listSessions(limit?: number, archived?: boolean): SessionSummary[];
    readonly o: Pick<EngineOptions, "log">;
    removeWorktree(path: string, worktree: string, deleteIgnored?: string, check?: (plan: Removal) => Promise<void>): Promise<RemoveWorktreeResult>;
    readonly runtimes: Map<string, Runtime>;
    unload(rt: Runtime): Promise<void>;
}

export class SessionArchive {
    constructor(private readonly host: SessionArchiveHost) {}

    private archiving = new Set<string>();

    /** Worktrees being made again as their sessions open (putBackWorktree), by session. */
    private puttingBack = new Map<string, Promise<{ path: string; at?: number }>>();

    /**
     * A session whose worktree was removed with nothing in it as it was archived: its worktree made again, as it was,
     * before it's opened (after Undo, say). Its folder and Git entry's time (for #395's records), until it's opened.
     * Nothing to put back: undefined at once, so an open with none goes on before anything else can (a delete).
     */
    putBackWorktree(id: string): Promise<{ path: string; at?: number }> | undefined {
        let run = this.puttingBack.get(id);
        if (!run) {
            const removed = readStore().unusedRemoved?.[id];
            if (!removed || !within(removed.path)(this.sessionWhere(id).cwd)) return undefined;
            const entry = async () => (await madeWorktrees(removed.main).catch((): MadeWorktree[] => [])).find((w) => w.path === removed.path);
            const back = async () => {
                // Made again before (its session's open failed after, say): that one, not another made in its folder since.
                if (isDir(removed.path)) {
                    const at = (await entry())?.at;
                    if (removed.restoredAt === undefined || at !== removed.restoredAt) throw new RpcError("Something else is in its folder now.", "path_exists");
                    return { path: removed.path, at };
                }
                await restoreWorktree(removed, this.host.o.log);
                const at = (await entry())?.at;
                updateStore((s) => {
                    const r = s.unusedRemoved?.[id];
                    if (r) r.restoredAt = at;
                });
                return { path: removed.path, at };
            };
            run = back().finally(() => this.puttingBack.delete(id));
            this.puttingBack.set(id, run);
        }
        return run.catch((e) => {
            if (e instanceof RpcError && e.code === "needs_trust") throw e;
            throw new RpcError(`This session's worktree was removed when it was archived, and couldn't be made again: ${(e as Error).message} The conversation is saved.`, "folder_missing");
        });
    }

    /** A session's folder, live or from its file, and the file (for whether another process has it open). */
    sessionWhere(id: string): { cwd: string; file?: string } {
        const rt = this.host.runtimes.get(id);
        const file = findSessionAnywhere(id);
        if (rt) return { cwd: rt.ws.cwd, file };
        const cwd = file ? sessionFolder(file) : undefined;
        if (!cwd) throw new RpcError(`No session ${id}`, "not_found");
        return { cwd, file };
    }

    /**
     * Why archiving this session keeps its worktree, if it does. Another
     * session (in the sidebar, or open) working there keeps it; so do this one
     * still working or open elsewhere, a lock, and commits no remote branch has.
     * Changes in the worktree are Git's to refuse, at removal.
     */
    /** `unpushed: false`: commits aren't looked at (an unused worktree has none of its own). */
    private async keepReason(client: EngineClient, id: string, file: string | undefined, cwd: string, wt: WorktreeInfo, o: { unpushed?: boolean } = {}): Promise<{ reason: string; code: string } | undefined> {
        const rt = this.host.runtimes.get(id);
        if (rt && !rt.idle) return { reason: "This session is still working, or waiting for you. Stop it, or let it finish, to remove its worktree.", code: "running" };
        if ([...this.host.clients].some((c) => c !== client && c.subs.has(id))) return { reason: "This session is open in another window. Close it there to remove its worktree.", code: "open_elsewhere" };
        if (file && sessionHolder(file) !== undefined) return { reason: "This session is open in another Cavvy process (a terminal, say). Close it there to remove its worktree.", code: "open_elsewhere" };
        const inside = within(wt.path);
        const other = this.host.listSessions(Infinity).find((s) => s.id !== id && inside(s.cwd));
        if (other) return { reason: `“${other.title}” also works in this worktree, so it stays.`, code: "shared" };
        // Its own side chat (open, or closed and kept for Undo) goes with it: not another session.
        if ([...this.host.runtimes.values()].some((r) => r.id !== id && r.side?.of !== id && inside(r.ws.cwd))) return { reason: "Another open session works in this worktree, so it stays.", code: "shared" };
        if (wt.locked !== undefined) return { reason: `The worktree is locked${wt.locked ? ` (${wt.locked})` : ""}.`, code: "locked" };
        return o.unpushed === false ? undefined : await this.unpushedKeep(cwd, wt);
    }

    /** Commits at the worktree's HEAD no remote branch has keep it. */
    private async unpushedKeep(cwd: string, wt: WorktreeInfo): Promise<{ reason: string; code: string } | undefined> {
        try {
            const why = await unpushedReason({ path: cwd, worktree: wt.path });
            return why ? { reason: why, code: "unpushed" } : undefined;
        } catch (e) {
            // The removal dialog must still offer its explicit Trust and remove action.
            if (e instanceof RpcError && e.code === "needs_trust") return undefined;
            return { reason: (e as Error).message, code: e instanceof RpcError && e.code ? e.code : "unchecked" };
        }
    }

    async archiveOffer(client: EngineClient, id: string): Promise<ArchiveOffer> {
        const { cwd, file } = this.sessionWhere(id);
        const found = isDir(cwd) ? managedWorktreeOf(cwd) : undefined;
        if (!found) return { removable: false };
        const worktree = { path: found.worktree.path, branch: found.worktree.branch, main: found.main };
        const kept = await this.keepReason(client, id, file, cwd, found.worktree, { unpushed: false });
        if (kept) return { worktree, removable: false, reason: kept.reason };
        if (await this.unusedWorktree(id, cwd, found).catch(() => undefined)) return { worktree, removable: true, unused: true };
        const keep = await this.unpushedKeep(cwd, found.worktree);
        return keep ? { worktree, removable: false, reason: keep.reason } : { worktree, removable: true };
    }

    /**
     * The worktree the session works in, if nothing in it would be lost (no changes, no commits of its own, no ignored
     * files, still at its base), Cavvy made it (its marker), and `worktree.cleanup` is "auto": its marker, to remove it and
     * its branch without asking.
     */
    async unusedWorktree(id: string, cwd: string, found: { worktree: WorktreeInfo; main: string }): Promise<WorktreeMarker | undefined> {
        // As the setting is now, not as an open workspace last read it; asked, not assumed, while a file that could hold
        // it can't be read.
        if ((["user", "project", "local"] as const).some((scope) => unreadableSettings(settingsPath(scope, cwd)))) return undefined;
        if (worktreeSettings(loadSettings(cwd, { trusted: isTrusted(cwd) })).cleanup !== "auto") return undefined;
        const marker = readMarker(found.worktree.path);
        if (!marker || marker.ownBranch === false || marker.branch !== found.worktree.branch) return undefined;
        // Another session works there, an archived one too (opened again, it needs the folder): asked, not removed.
        if (listAllSessions(Infinity, { match: (s) => s.id !== id && within(found.worktree.path)(s.cwd) }).length) return undefined;
        const rt = this.host.runtimes.get(id);
        const others = [...[...this.host.runtimes.values()].filter((r) => r !== rt && r.side?.of !== id).flatMap((r) => r.folders), ...[...this.host.closingIn.values()].flat(), ...heldSessionFolders()];
        const { work } = await worktreeWork({ main: found.main, path: found.worktree.path, marker, inUse: (dir) => others.some(within(dir)) }, this.host.o.log);
        return isPristine(work) ? marker : undefined;
    }

    /**
     * Archive, and remove the managed worktree the session works in with
     * PR 13's removal unchanged (no --force; the branch stays), plus a check
     * of its own: every commit is on a remote branch, checked right before Git
     * runs. Trust and ignored files need the user, so they come first and
     * nothing is done until they've answered; anything else that keeps the
     * worktree still archives the session, and says why. The session, open in
     * the window that asked, is closed properly first: removal refuses while
     * one is open there.
     */
    /** `unused`: only as archiveOffer's `unused` said, checked again: else nothing's done (`code` "not_unused"), and the window asks. */
    async archiveAndRemove(client: EngineClient, id: string, deleteIgnored?: string, unused?: boolean): Promise<ArchiveResult> {
        if (this.archiving.has(id)) throw new RpcError("This session is already being archived.", "busy");
        this.archiving.add(id);
        try {
            const { cwd, file } = this.sessionWhere(id);
            const found = isDir(cwd) ? managedWorktreeOf(cwd) : undefined;
            if (!found) throw new RpcError("This session isn't in a worktree Cavvy manages, so there's no worktree to remove.", "not_managed");
            const wt = found.worktree.path;
            let closed = false;
            const done = (removed: boolean, kept?: string, code?: string): ArchiveResult => {
                this.host.flags.setFlag(id, "archived", true);
                return { archived: true, removed, kept, code, worktree: wt, main: found.main, closed };
            };
            // Its branch goes too, only while it's still where it started (deleteBranchAtBase): nothing on it to lose, pushed or not.
            const untouched = unused ? await this.unusedWorktree(id, cwd, found).catch(() => undefined) : undefined;
            if (unused && !untouched) throw new RpcError("Something changed in this session's worktree.", "not_unused");
            // Removing it forgets that its trust is its own: kept with it, for when it's made again.
            const ownTrust = untouched && trustIsOwn(wt) ? { ownTrust: true as const } : {};
            const keep = await this.keepReason(client, id, file, cwd, found.worktree, { unpushed: !untouched });
            if (keep) return done(false, keep.reason, keep.code);
            const rt = this.host.runtimes.get(id);
            // As removal will see it, but with this session not counting yet: it's still open, and only closed once nothing needs asking.
            const others = [...[...this.host.runtimes.values()].filter((r) => r !== rt && r.side?.of !== id).flatMap((r) => r.folders), ...[...this.host.closingIn.values()].flat(), ...heldSessionFolders()];
            let plan: Removal;
            try {
                plan = planRemoval({ path: cwd, worktree: wt, inUse: (dir) => others.some(within(dir)) });
            } catch (e) {
                if (e instanceof RpcError && e.code !== "needs_trust") return done(false, e.message, e.code);
                throw e;
            }
            let waiting;
            try {
                waiting = await ignoredWaiting(plan, deleteIgnored, this.host.o.log);
            } catch (e) {
                if (e instanceof RpcError) return done(false, e.message, e.code);
                throw e;
            }
            if (waiting) return { archived: false, ignored: waiting.ignored, total: waiting.total, confirm: waiting.confirm };
            if (rt) {
                // Checked again now, after the awaits above: a turn started, or another window opened it, meanwhile.
                if (this.host.runtimes.get(id) !== rt || !rt.idle) return done(false, "This session started working again, so its worktree stays.", "running");
                if ([...this.host.clients].some((c) => c !== client && c.subs.has(id))) return done(false, "This session was opened in another window, so its worktree stays.", "open_elsewhere");
                client.subs.delete(id);
                closed = true;
                await this.host.unload(rt);
            }
            try {
                const r = await this.host.removeWorktree(cwd, wt, deleteIgnored, async () => {
                    // Unused: checked again here, with the folder reserved (worktreeWork's HEAD and branch at its base).
                    if (untouched && !(await this.unusedWorktree(id, cwd, found).catch(() => undefined))) throw new RpcError("Something changed in this session's worktree, so it stays.", "not_unused");
                    const why = untouched ? undefined : await unpushedReason({ path: cwd, worktree: wt });
                    if (why) throw new RpcError(why, "unpushed");
                    // Closing the runtime and checking Git both yield: another saved session may have
                    // been restored meanwhile. Check all sessions while new opens are reserved out.
                    const other = this.host.listSessions(Infinity).find((s) => s.id !== id && within(wt)(s.cwd));
                    if (other) throw new RpcError(`“${other.title}” also works in this worktree, so it stays.`, "shared");
                });
                if (!r.removed) return done(false, "Its ignored files changed while you were deciding, so it was kept. Remove it from the worktree picker to see them again.", "ignored_changed");
                if (untouched) {
                    if (untouched.branch !== undefined) deleteBranchAtBase(found.main, untouched.branch, untouched.base);
                    // Opened again, it's made again (putBackWorktree).
                    updateStore((s) => {
                        const list = { ...s.unusedRemoved };
                        delete list[id];
                        list[id] = { main: found.main, path: wt, marker: untouched, ...ownTrust };
                        s.unusedRemoved = Object.fromEntries(Object.entries(list).slice(-MAX_UNUSED_REMOVED));
                    });
                }
                return done(true);
            } catch (e) {
                if (e instanceof RpcError) return done(false, e.message, e.code);
                throw e;
            }
        } finally {
            this.archiving.delete(id);
        }
    }
}

/** Worktrees removed as unused remembered; an older one's session can't be opened again (its folder's gone), as before. */
export const MAX_UNUSED_REMOVED = 500;
