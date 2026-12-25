// The user's other machines: the servers this one is connected to, and the phones that reach it.
import type { ServerSetup } from "../tools/server-tools";
import { peerOps, type PeerHost } from "./session-peers";
import { answerPeers, peersDenied } from "./far-peers";
import { homedir } from "os";
import { loadSettings, loadScopeChecked, type Settings } from "../config/settings";
import { lendingMode } from "../permissions/modes";
import { RpcError } from "../util/rpc-error";
import { requireServer, getServer } from "../servers/store";
import { SocksForward, type BrowserProxy } from "../servers/socks";
import type { EngineClient, EngineOptions } from "./engine";
import type { ServerEvent } from "./protocol/events";
import type { BrowserLoan } from "./browser-loan";
import type { Lending } from "./lending";

/** What it needs of the engine. */
export interface MachinesHost {
    broadcast(ev: ServerEvent): void;
    readonly browsers: Pick<BrowserLoan, "guestBrowsing">;
    bypassAllowed(cwd: string, user?: Settings): boolean;
    readonly clients: Set<EngineClient>;
    readonly lending: Pick<Lending, "dropGuests" | "lend" | "lendsNow">;
    numbered<E extends ServerEvent>(ev: E): E;
    readonly o: Pick<EngineOptions, "away" | "log" | "serverBuilds">;
    peerHost(): PeerHost;
}

export class Machines {
    constructor(private readonly host: MachinesHost) {}

    /** Fallback SOCKS5 forwards created if a guest session opens before serverLinks is initialized. */
    directSocks = new Map<string, SocksForward>();

    /** SOCKS5 proxy for a server's lent browser tabs: started when the first lent tab opens, stopped when none remain. */
    serverProxy(name: string): BrowserProxy {
        if (this.serverLinks) return this.serverLinks.socksProxy(name);
        let f = this.directSocks.get(name);
        if (!f) {
            f = new SocksForward(() => requireServer(name));
            this.directSocks.set(name, f);
        }
        return f;
    }

    stopProxies() {
        for (const f of this.directSocks.values()) f.stop();
        this.directSocks.clear();
    }

    serverLinks?: import("../servers/manager").ServerLinks;

    /** The window a server's progress is told to: the one that last asked for something slow of it. */
    serverAskers = new Map<string, EngineClient>();

    /** The user's phones and this machine's end of the connection from them (src/link/link.ts): the server's, which has the port. */
    phones?: import("../link/link").PhoneLink;

    phoneLink() {
        if (!this.phones) throw new RpcError("Phones can't connect to this Cavvy.", "unsupported");
        return this.phones;
    }

    /** The user's servers let `phone` in too (introduce.ts); on a server, none. */
    async introducePhone(phone: import("../link/store").Phone): Promise<import("../link/introduce").Introductions> {
        if (this.host.o.away) return { machines: [], names: [], waiting: [] };
        const known = (await import("../servers/store")).listServers().map((s) => s.name);
        if (!known.length) return { machines: [], names: [], waiting: [] };
        const links = await this.servers();
        links.watchAll();
        // One this computer hasn't reached yet (Cavvy just opened): given a moment.
        await Promise.race([Promise.all(known.map((n) => links.reached(n))), new Promise((r) => setTimeout(r, 6000))]);
        const { introduce } = await import("../link/introduce");
        // As it's on the list now, after that wait: one removed meanwhile isn't let in anywhere.
        const now = this.phones?.phone(phone.id);
        return now ? introduce(now, known, links.connectedServers()) : { machines: [], names: known, waiting: [] };
    }

    /** Off this machine's list, and written down for the servers before it's said to be done: each hears it now, or once it can. */
    async removePhone(id: string) {
        const link = this.phoneLink();
        if (this.host.o.away) return link.remove(id);
        const [{ forget }, { listServers }] = await Promise.all([import("../link/introduce"), import("../servers/store")]);
        let known: string[] = [];
        let untold: Error | undefined;
        // What the servers are to hear is written first, once it's sure this Cavvy may change the list: quitting between
        // the two never leaves the phone in on them with nothing to say so.
        link.remove(id, () => {
            try {
                known = listServers().map(whereIs);
                if (known.length) forget(id, known);
            } catch (e) {
                untold = e as Error;
            }
        });
        if (untold) throw new RpcError(`It's removed here, but your servers can't be told: ${untold.message}`, "failed");
        if (!known.length) return;
        const links = await this.servers();
        links.watchAll();
        for (const name of links.connectedServers().keys()) void this.phonesSettle(name);
    }

    /** The window whose Phone page asked for the code there is. */
    codeShownBy?: EngineClient;

    private phonesSettling = new Set<string>();

    private async phonesSettle(name: string) {
        if (this.phonesSettling.has(name)) return;
        this.phonesSettling.add(name);
        try {
            const [{ settle, owed }, { getServer }] = await Promise.all([import("../link/introduce"), import("../servers/store")]);
            const entry = getServer(name);
            if (!entry || !owed(whereIs(entry))) return;
            const server = this.serverLinks?.connectedServers().get(name);
            // Connected, and too busy to hear it: told again. One that isn't is told once it is (onOverview).
            if (server && !(await settle(whereIs(entry), server))) (setTimeout(() => void this.phonesSettle(name), 15_000) as { unref?: () => void }).unref?.();
        } catch (e) {
            this.host.o.log?.(`phones: ${(e as Error).message}`);
        } finally {
            this.phonesSettling.delete(name);
        }
    }

    /**
     * The servers this Cavvy reaches, made when a window first asks (nothing of them is loaded before). `asking`:
     * the server whose progress this window is to be told. A server's own Cavvy offers none of this: what it may
     * reach is decided where its user sits.
     */
    async servers(client?: EngineClient, asking?: string) {
        if (this.host.o.away) throw new RpcError("Servers are managed from your own machine.", "unsupported");
        if (!this.serverLinks) {
            const { ServerLinks } = await import("../servers/manager");
            this.serverLinks = new ServerLinks({
                source: this.host.o.serverBuilds,
                onProgress: (e) => this.serverAskers.get(e.name)?.send({ type: "servers.progress", ...e }),
                onLink: (e) => this.host.broadcast({ type: "servers.link", ...e }),
                onOverview: (machine) => {
                    if (machine.state === "connected") void this.phonesSettle(machine.name);
                    const ev = this.host.numbered({ type: "servers.overview", machine });
                    for (const c of this.host.clients) if (c.watching) c.send(ev);
                },
                onSession: (name, change) => {
                    const ev = this.host.numbered({ type: "servers.session", name, ...change });
                    for (const c of this.host.clients) if (c.watching) c.send(ev);
                },
                lends: () => this.host.lending.lendsNow(),
                browsing: (name) => [...this.host.browsers.guestBrowsing].flatMap((k) => (k.startsWith(`${name}\0`) ? [k.slice(name.length + 1)] : [])),
                lendMode: () => lendingMode(loadSettings(homedir(), { trusted: false }), homedir(), this.host.bypassAllowed(homedir())),
                lend: (name, call, signal) => this.host.lending.lend(name, call, signal),
                // The user's own machine keeps its skills and commands on its servers.
                sync: !this.host.o.away,
                // What a session on a server asks about the user's other machines' sessions: this computer answers.
                peers: (name, op, params) =>
                    answerPeers(name, op, params, peerOps(this.host.peerHost(), false), this.serverLinks?.connectedServers() ?? new Map(), (tool) => {
                        // This computer's own rules for the session tools hold for what a server asks through it: of its sessions, and of the other servers'.
                        const { settings, unreadable } = loadScopeChecked("user", homedir());
                        if (unreadable) return "Cavvy on your computer couldn't read its settings, so it doesn't answer about sessions on other machines.";
                        if (peersDenied(settings.permissions?.deny ?? [], tool)) return `Your computer's settings deny ${tool}, so sessions on other machines can't use it through your computer.`;
                        // A rule that asks first: there's nobody to ask for a call from another machine, so it isn't made.
                        return peersDenied(settings.permissions?.ask ?? [], tool) ? `Your computer's settings ask before ${tool}, and a call from another machine can't be asked about there, so it isn't made. Ask the user to do it themselves.` : undefined;
                    }),
                onNotice: (name, n) => {
                    // A window on that server hears it from there. Otherwise one window says it, not each of them.
                    if ([...this.host.clients].some((c) => c.machine === name)) return;
                    this.oneWatching()?.send({ type: "servers.notify", name, ...n });
                },
            });
        }
        if (asking && client) this.serverAskers.set(asking, client);
        return this.serverLinks;
    }

    private setup?: Promise<ServerSetup>;

    /**
     * The user's servers as an agent's tools use them (ServerKey, ServerAdd, ServerRemove): the same manager the
     * windows' Servers list uses. Loaded with the first call: what reaches a server isn't needed to start.
     */
    serverSetup(): ServerSetup {
        const real = () => (this.setup ??= import("../servers/agent-setup").then((m) => m.serverSetup({ links: () => this.servers(), settings: () => loadSettings(homedir(), { trusted: false }) })));
        return {
            get: async (name) => (await real()).get(name),
            names: async () => (await real()).names(),
            hasKey: async (name) => (await real()).hasKey(name),
            makeKey: async (name) => (await real()).makeKey(name),
            copy: async (name) => (await real()).copy(name),
            add: async (spec, o) => (await real()).add(spec, o).finally(() => void this.serversChanged()),
            remove: async (name, o) =>
                (await real())
                    .remove(name, o)
                    .finally(() => {
                        // Only once it's gone from the list: a teardown that failed leaves it, and its sessions, as they were.
                        if (!getServer(name)) this.host.lending.dropGuests(name);
                        void this.serversChanged();
                    }),
        };
    }

    /** An agent added or removed a server: windows hear how many there are now (the first one changes what a window shows). `phones`: a window did, and only the phones are told. */
    async serversChanged(phones = false) {
        const count = await import("../servers/store").then((m) => m.listServers().length, () => 0);
        for (const c of this.host.clients) if (!c.machine && (!phones || c.far)) c.send({ type: "servers.changed", count });
    }

    /** The window that says what another machine's session has to tell: one on this computer if there is one, else the first that shows them. */
    oneWatching(): EngineClient | undefined {
        const watching = [...this.host.clients].filter((c) => c.watching);
        return watching.find((c) => !c.machine) ?? watching[0];
    }
}

/** Which server a phone's removal is for: its name can be another's later. (A destination has no space, and can end like a port.) */
export const whereIs = (s: { destination: string; port?: number }) => (s.port ? `${s.destination} ${s.port}` : s.destination);
