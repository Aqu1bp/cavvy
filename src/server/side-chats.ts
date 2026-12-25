// Side chats: a throwaway fork beside a session, closed with it, and kept a moment after it's closed so closing can be undone.
import { attachmentsDir } from "./attachments";
import { keepSideChatLinks } from "./cli-import";
import { modelRef } from "../providers/types";
import { join } from "path";
import { APP_VERSION } from "../config/paths";
import { mkdirSync, rmSync } from "fs";
import { newSessionId, Session } from "../agent/session";
import { sideChatCut, sideChatDir } from "../agent/side-chat";
import { RpcError } from "../util/rpc-error";
import { Runtime } from "./runtime";
import type { EngineOptions, EngineClient } from "./engine";
import type { Workspace } from "./workspace";
import type { ServerEvent } from "./protocol/events";

/** What it needs of the engine. */
export interface SideChatsHost {
    readonly clients: Set<EngineClient>;
    readonly keptSince: Map<string, number>;
    numbered<E extends ServerEvent>(ev: E): E;
    readonly o: Pick<EngineOptions, "sideChatKeepMs" | "sideChatUndoMs">;
    readonly runtimes: Map<string, Runtime>;
    startRuntime(ws: Workspace, session: Session, o: ConstructorParameters<typeof Runtime>[3]): Runtime;
    unload(rt: Runtime): Promise<void>;
}

export class SideChats {
    constructor(private readonly host: SideChatsHost) {}

    /**
     * Side chats closed a moment ago, by their parent's id: kept for Undo (closeSideChat). `deleted`: closed as their
     * parent was deleted, and put back with it when it's opened again after an Undo (openSession). `woken`: what it
     * left running could start its turns, and can again once it's back.
     */
    closedSideChats = new Map<string, { rt: Runtime; timer: ReturnType<typeof setTimeout>; woken: boolean; deleted?: true }>();

    /** This Cavvy is stopping: they close with the other sessions, not when their Undo is up. */
    stop() {
        for (const closed of this.closedSideChats.values()) clearTimeout(closed.timer);
    }

    /**
     * The session's side chat (src/agent/side-chat.ts), opened now if it has none, with `text` sent to it. It's given
     * the session's conversation as it is now (a turn under way, up to its last step; none yet, nothing), works in its
     * folder with its model, accounts, speed and permission mode as they are now, and isn't listed. Its mode is its own
     * after that, as another session's would be: a change to either doesn't reach the other.
     */
    async openSideChat(parent: Runtime, text?: string): Promise<Runtime> {
        if (parent.side) throw new RpcError("A side chat can't have a side chat of its own.", "invalid");
        if (parent.guest) throw new RpcError("This session can't have a side chat.", "invalid");
        let rt = parent.sideChat ? this.host.runtimes.get(parent.sideChat) : undefined;
        if (!rt) {
            // A new one: the one closed a moment ago can't be brought back any more.
            this.dropClosedSideChat(parent.id);
            // Read for it if the parent doesn't hold them (a long agent CLI session), and let go of again there: the side
            // chat holds the one copy. Otherwise the parent's own, shared.
            const held = !parent.session.historyDigest;
            const all = parent.session.messages;
            const context = all.slice(0, sideChatCut(all));
            // Once what reading them left for this task is gone (Session.readMessages), and not while it works (as Runtime).
            if (!held) queueMicrotask(() => !parent.busy && parent.session.letGoOfMessages());
            const id = newSessionId();
            const dir = sideChatDir(id);
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            const session = new Session({ id, cwd: parent.session.meta.cwd, createdAt: Date.now(), version: APP_VERSION, system: parent.session.meta.system }, { file: join(dir, `${id}.jsonl`) });
            for (const provider of ["claude-code", "codex"]) session.setAccount(provider, parent.session.accountId(provider));
            if (parent.model) session.setModel(modelRef(parent.model));
            if (parent.session.fastMode !== undefined) session.setFastMode(parent.session.fastMode);
            if (parent.session.workdir) session.setWorkdir(parent.session.workdir);
            session.setTitle("Side chat");
            try {
                // Never looser than the session: its mode (Bypass only where it's allowed, which the Runtime checks as anywhere).
                rt = this.host.startRuntime(parent.ws, session, { mode: parent.mode, resumed: false, side: { of: parent.id, context } });
            } catch (e) {
                session.release();
                rmSync(dir, { recursive: true, force: true });
                throw e;
            }
            this.host.runtimes.set(id, rt);
            await rt.ready.catch(() => undefined);
            if (parent.effort) rt.setEffort(parent.effort);
            parent.sideChatChanged(id, rt.status);
        }
        if (text?.trim()) await rt.send(text.trim());
        return rt;
    }

    /**
     * The session's side chat closed: out of its tab at once, its turn stopped. Kept for a while, so Undo can bring it
     * back as it was (reopenSideChat), then discarded; at once if the session gets a new one, closes or is archived.
     */
    closeSideChat(parent: Runtime, deleted = false) {
        const side = parent.sideChat ? this.host.runtimes.get(parent.sideChat) : undefined;
        if (!side) return;
        this.dropClosedSideChat(parent.id);
        parent.sideChatChanged(undefined);
        // Nothing it left running starts a turn of its own while it's out of its tab.
        const wakes = side.toolState.wakes;
        const woken = !side.busy && wakes?.isPaused === false;
        side.interrupt({ queueBack: true });
        wakes?.pause();
        const timer = setTimeout(() => this.dropClosedSideChat(parent.id), this.host.o.sideChatUndoMs ?? SIDE_CHAT_UNDO_MS);
        timer.unref?.();
        this.closedSideChats.set(parent.id, { rt: side, timer, woken, ...(deleted ? { deleted } : {}) });
    }

    /** The side chat closed a moment ago, back in its tab. */
    reopenSideChat(parent: Runtime): string {
        const closed = this.closedSideChats.get(parent.id);
        if (!closed || parent.sideChat || this.host.runtimes.get(closed.rt.id) !== closed.rt) throw new RpcError("That side chat is gone.", "not_found");
        clearTimeout(closed.timer);
        this.closedSideChats.delete(parent.id);
        if (closed.woken) closed.rt.toolState.wakes?.resume();
        parent.sideChatChanged(closed.rt.id, closed.rt.status);
        return closed.rt.id;
    }

    /** The side chat closed a moment ago, discarded now. */
    dropClosedSideChat(parentId: string): Promise<void> | undefined {
        const closed = this.closedSideChats.get(parentId);
        if (!closed) return;
        clearTimeout(closed.timer);
        this.closedSideChats.delete(parentId);
        return this.discardSideChat(closed.rt);
    }

    /** A side chat closed: its turn stopped, its runtime let go of, its files removed. Its parent's tab goes. */
    async discardSideChat(rt: Runtime): Promise<void> {
        if (!rt.side) return;
        const parent = this.host.runtimes.get(rt.side.of);
        if (parent?.sideChat === rt.id) parent.sideChatChanged(undefined);
        for (const c of this.host.clients) if (c.subs.delete(rt.id)) c.send(this.host.numbered({ type: "sessions.remove", id: rt.id }));
        if (this.host.runtimes.get(rt.id) === rt) {
            rt.interrupt({ queueBack: true });
            await this.host.unload(rt);
        }
        keepSideChatLinks(sideChatDir(rt.id));
        rmSync(sideChatDir(rt.id), { recursive: true, force: true });
        // What was attached to its messages, saved in the project.
        rmSync(join(attachmentsDir(rt.ws.cwd), rt.id), { recursive: true, force: true });
    }

    /**
     * A session whose window went away, kept open for its side chat (closing it would discard that): while that works,
     * and for SIDE_CHAT_KEEP_MS after. Not one a window closed (session.close).
     */
    keptForSideChat(id: string): boolean {
        const rt = this.host.runtimes.get(id);
        const side = rt?.sideChat ? this.host.runtimes.get(rt.sideChat) : undefined;
        const since = this.host.keptSince.get(id);
        if (since === undefined || !side || [...this.host.clients].some((c) => c.subs.has(id))) {
            this.host.keptSince.delete(id);
            return false;
        }
        if (!side.idle) this.host.keptSince.set(id, Date.now());
        else if (Date.now() - since >= (this.host.o.sideChatKeepMs ?? SIDE_CHAT_KEEP_MS)) {
            this.host.keptSince.delete(id);
            return false;
        }
        return true;
    }
}

/** How long a closed side chat can be brought back (the toast's Undo, which waits while it's pointed at). */
export const SIDE_CHAT_UNDO_MS = 60_000;

/**
 * How long a session with a side chat waits for a window that went away (a server's, whose network dropped, or whose
 * laptop slept) before it's closed, and its side chat with it: longer than a reload's UNLOAD_AFTER_MS. Never while the
 * side chat works: its answer is there when the window is back.
 */
export const SIDE_CHAT_KEEP_MS = 10 * 60_000;
