// Whose browser a session's pages are in: its own here, a project's before it has a session, or the one the user's Mac lends.
import { lentProfile, Runtime } from "./runtime";
import { PermissionChecker } from "../permissions/checker";
import { isTrusted } from "../config/trust";
import { loadSettings } from "../config/settings";
import { randomUUID } from "crypto";
import { RpcError } from "../util/rpc-error";
import { expandHome, isDir, str } from "./rpc/args";
import { resolve } from "path";
import { BrowserSession } from "../browser/session";
import type { BrowserState } from "./protocol";
import type { EngineClient, EngineOptions } from "./engine";
import type { Lending } from "./lending";
import type { Machines } from "./machines";
import type { Workspace } from "./workspace";

/** What it needs of the engine. */
export interface BrowserLoanHost {
    readonly away: boolean;
    readonly clients: Set<EngineClient>;
    readonly lending: Pick<Lending, "guestTouched">;
    lendingFolder(client: EngineClient, name: string): Promise<string>;
    readonly machines: Pick<Machines, "serverLinks" | "serverProxy">;
    readonly o: Pick<EngineOptions, "away">;
    readonly runtimes: Map<string, Runtime>;
    readonly workspaces: Map<string, Workspace>;
}

export class BrowserLoan {
    constructor(private readonly host: BrowserLoanHost) {}

    /** The session's browser changed: the windows that have it open (or show the lent server session) hear of it. */
    sendBrowser(sessionId: string, state: BrowserState) {
        const rt = this.host.runtimes.get(sessionId);
        const out = rt ? this.browserStateFor(rt, state) : state;
        const lentTo = rt?.guestOf;
        const shown = lentTo !== undefined && rt?.guestSession ? `${lentTo}\0${rt.guestSession.id}` : undefined;
        for (const c of this.host.clients) if (c.subs.has(sessionId) || (lentTo !== undefined && c.machine === lentTo) || (shown && c.lentShown?.has(shown))) c.send({ type: "browser.state", sessionId, state: out });
        // Tell the server when a guest session flips between 0 and >0 tabs so non-lending viewers can show the one-line note.
        if (lentTo !== undefined && rt?.guestSession) {
            const open = state.tabs.length > 0;
            const key = `${lentTo}\0${rt.guestSession.id}`;
            if (open !== this.guestBrowsing.has(key)) {
                if (open) this.guestBrowsing.add(key);
                else this.guestBrowsing.delete(key);
                this.host.machines.serverLinks?.browsing(lentTo, rt.guestSession.id, open);
            }
        }
    }

    /** Guest sessions on this Mac that currently have >=1 lent browser tab open (`name\0sessionId`). */
    guestBrowsing = new Set<string>();

    /** On a server: sessions whose pages a connected Mac currently has open, by lender client. */
    macBrowsing = new Map<EngineClient, Set<string>>();

    /** On a server: sessions not open here whose pages were on a Mac that went away, until their agent is told (takeMacBrowserLost). */
    macBrowserLost = new Set<string>();

    /** Whether this session's pages were on a Mac that has gone since: said once. */
    takeMacBrowserLost(sessionId: string): boolean {
        return this.macBrowserLost.delete(sessionId);
    }

    private isBrowsingOnMac(sessionId: string): boolean {
        for (const set of this.macBrowsing.values()) if (set.has(sessionId)) return true;
        return false;
    }

    // One browser for the window's new-session screen. The window and its separate picture
    // connection present the same key. A different project gets a fresh set of tabs.
    // `server`: the project is a folder on that server: its pages open here, as its sessions' do.
    projectBrowsers = new Map<EngineClient, { id: string; key: string; server?: string; browser: BrowserSession }>();

    async projectBrowser(client: EngineClient, cwd: string, server?: string) {
        // A server's folder: this machine's browser, set up as the one it lends that server's sessions (Runtime).
        const root = server !== undefined ? await this.host.lendingFolder(client, server) : resolve(expandHome(cwd));
        if (server === undefined && !isDir(root)) throw new RpcError("Project folder not found", "not_found");
        const key = server !== undefined ? `${server}\0${cwd}` : root;
        const old = this.projectBrowsers.get(client);
        if (old?.key === key) return { id: old.id };
        if (old) void old.browser.dispose();
        const id = "project-" + randomUUID();
        const config = loadSettings(root, { trusted: server === undefined && isTrusted(root) });
        const settings = () => this.host.workspaces.get(root)?.settings ?? config;
        const checker = new PermissionChecker(settings, root);
        const browser = new BrowserSession({
            root, settings, allowFile: false, far: this.host.away,
            refuse: (url, approved) => checker.urlRefusal(url, approved),
            ...(server !== undefined ? { profile: lentProfile(server), proxy: this.host.machines.serverProxy(server) } : {}),
        });
        browser.onChange(() => client.send({ type: "browser.state", sessionId: id, state: browser.state() }));
        this.projectBrowsers.set(client, { id, key, ...(server !== undefined ? { server } : {}), browser });
        return { id };
    }

    browserFor(client: EngineClient, id: string, touch = false) {
        const rt = this.host.runtimes.get(id);
        if (rt) {
            if (touch) this.host.lending.guestTouched(rt);
            return rt.browser;
        }
        for (const [owner, project] of this.projectBrowsers) {
            if (project.id === id && (owner === client || (owner.window && owner.window === client.window && owner.signedInAs === client.signedInAs))) return project.browser;
        }
        return undefined;
    }

    requireBrowser(client: EngineClient, id: unknown, touch = false) {
        const browser = this.browserFor(client, str(id, "id"), touch);
        if (!browser) throw new RpcError("That session isn't open", "not_open");
        return browser;
    }

    browserState(id: string, browser: BrowserSession) {
        const rt = this.host.runtimes.get(id);
        return rt ? this.browserStateFor(rt) : browser.state();
    }

    /** BrowserState for a session, adding `onMac: true` on a server when its pages are open on the lending Mac. */
    private browserStateFor(rt: Runtime, state = rt.browser.state()): BrowserState {
        if (this.host.o.away && state.tabs.length === 0 && this.isBrowsingOnMac(rt.id)) {
            return { ...state, status: "idle", onMac: true };
        }
        return state;
    }
}
