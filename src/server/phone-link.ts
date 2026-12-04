// Phones, on the user's own computer (docs/mobile.md). The desktop app's Cavvy
// listens for them on the local network, over TLS with a certificate made here
// that the phone pins (its SHA-256 is in the pairing code), and only while a
// phone is paired or a code waits to be scanned.
//
//   - Pairing: a window asks for a code (phones.pair) and shows it as a QR
//     code. The phone scans it, reaches this computer at one of the addresses
//     in it, and trades the code (good once, for two minutes) for a token of
//     its own, sending its name and its SSH public key.
//   - From then on the phone connects with that token, and is a window like
//     any other: the same requests, the same events.
//   - Each of the user's servers gets the phone's key (src/servers/phones.ts),
//     so the phone reaches them itself when this computer is away. The phone
//     asks which servers there are (phone.servers): how to reach each, its host
//     keys as this computer knows them, and whether its key is there yet.
//
// A request from a page is refused: a browser names the page's origin, and the
// only origin let in is the phone's own end of its link (http://127.0.0.1:<port>,
// as React Native sends it). Nothing else is served on that port.

import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "fs";
import { networkInterfaces, hostname, userInfo } from "os";
import { join } from "path";
import type { ServerEvent, PhoneInfo, PhoneServer } from "./protocol";
import type { EngineClient } from "./engine";
import { registerSecret } from "../util/redact";
import { certFingerprint, pemToDer, selfSigned } from "../util/x509";
import { childEnv } from "../util/env";
import { getServer, listServers, type ServerEntry } from "../servers/store";
import { PhoneRelay } from "../servers/phone-relay";
import {
    PairingCodes,
    addPhone,
    addPhoneTo,
    cleanPhoneName,
    forgetServer,
    getPhone,
    goneFrom,
    hasPhones,
    listPhones,
    parsePhoneKey,
    phoneDir,
    phoneForToken,
    phoneScriptHash,
    phonesGone,
    removePhoneEntry,
    removePhonesFrom,
    serverReach,
    updatePhone,
    type PhoneEntry,
    type ServerReach,
} from "../servers/phones";

/** The port phones are first given, when it's free. */
export const PHONE_PORT = 47815;
/** How long what `ssh -G` said of a server is taken as still so. */
const REACH_MS = 5 * 60_000;
/** A server where the phone's key couldn't be put is tried again after this, when the phone asks. */
const RETRY_MS = 60_000;

/** The listening itself, which the server that has the websocket handlers does (server.ts). */
export interface PhoneListener {
    /** Listens on `port` (0: any free one) with this certificate, and says which port; throws when it can't. */
    start(port: number, tls: { cert: string; key: string }): number;
    stop(): void;
    /** How many connections that phone has open. */
    connections(id: string): number;
    /** Closes that phone's connections. */
    drop(id: string): void;
}

export interface PairAnswer {
    status: number;
    body: Record<string, unknown>;
}

/** What the engine asks of the phones (its phones.* and phone.* requests). */
export interface PhoneHub {
    pair(): Promise<{ url: string; expiresAt: number }>;
    list(): { phones: PhoneInfo[] };
    remove(id: string): void;
    servers(phone: string): Promise<{ servers: PhoneServer[] }>;
    serverAdded(name: string): void;
    serverRemoved(e: ServerEntry): void;
    /** Servers were added or removed some other way (an agent): each phone is set up on new ones, and told. */
    serversChanged(): void;
}

async function output(argv: string[]): Promise<string | undefined> {
    try {
        const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: childEnv() });
        const timer = setTimeout(() => proc.kill(), 5000);
        const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        clearTimeout(timer);
        return code === 0 ? out.trim() || undefined : undefined;
    } catch {
        return undefined;
    }
}

/** This computer's IPv4 addresses on its networks: Wi-Fi or Ethernet first (en0), no loopback or link-local. */
export function lanAddresses(): string[] {
    const all = networkInterfaces();
    const names = Object.keys(all).sort((a, b) => (a === "en0" ? -1 : b === "en0" ? 1 : a.localeCompare(b)));
    const out: string[] = [];
    for (const n of names) {
        for (const a of all[n] ?? []) {
            const v4 = a.family === "IPv4" || (a.family as unknown) === 4;
            if (v4 && !a.internal && !a.address.startsWith("169.254.") && !out.includes(a.address)) out.push(a.address);
        }
    }
    return out;
}

export class PhoneLink implements PhoneHub {
    private codes = new PairingCodes();
    private port?: number;
    private tls?: { cert: string; key: string; fingerprint: string };
    private adding = new Set<string>();
    private tried = new Map<string, number>();
    private reach = new Map<string, { at: number; key: string; r: Promise<ServerReach> }>();
    private idle?: ReturnType<typeof setTimeout>;
    private names?: Promise<{ mac: string; local?: string }>;
    private goneAt = 0;
    private relay: PhoneRelay;

    constructor(
        private readonly o: {
            listener: PhoneListener;
            clients: () => Iterable<EngineClient>;
            log: (message: string) => void;
            /** The port phones are first given (tests: 0, any free one). */
            port?: number;
        },
    ) {
        this.relay = new PhoneRelay(o.log, join(phoneDir(), "tunnels.json"));
    }

    /** At the server's start: listening if a phone is paired, and taking keys of removed phones off servers. */
    boot() {
        if (!hasPhones()) return;
        try {
            this.listen();
        } catch (e) {
            this.o.log(`phones: ${(e as Error).message}`);
        }
        this.cleanUp();
        this.relays();
    }

    stop() {
        if (this.idle) clearTimeout(this.idle);
        this.relay.stop();
        if (this.port !== undefined) this.o.listener.stop();
        this.port = undefined;
    }

    /**
     * A reverse tunnel to each server that has a phone's key, while this computer listens for phones: how a phone
     * away from this network reaches it (src/servers/phone-relay.ts).
     */
    private relays() {
        const phones = listPhones();
        this.relay.set(
            this.port,
            listServers().map((server) => ({ server, phones: phones.filter((p) => p.servers?.[server.name]?.state === "ready").map((p) => p.id) })),
        );
    }

    get listening(): number | undefined {
        return this.port;
    }

    get fingerprint(): string | undefined {
        return this.tls?.fingerprint;
    }

    // -----------------------------------------------------------------------
    // Listening

    private certificate(): { cert: string; key: string; fingerprint: string } {
        if (this.tls) return this.tls;
        const dir = phoneDir();
        mkdirSync(dir, { recursive: true, mode: 0o700 });
        const certFile = join(dir, "cert.pem");
        const keyFile = join(dir, "key.pem");
        let cert: string | undefined;
        let key: string | undefined;
        try {
            cert = readFileSync(certFile, "utf-8");
            key = readFileSync(keyFile, "utf-8");
        } catch {
            cert = key = undefined;
        }
        if (!cert || !key || !cert.includes("BEGIN CERTIFICATE") || !key.includes("PRIVATE KEY")) {
            const made = selfSigned("cavvy-phone-link");
            writeFileSync(keyFile, made.keyPem, { mode: 0o600 });
            chmodSync(keyFile, 0o600);
            writeFileSync(certFile, made.certPem, { mode: 0o644 });
            cert = made.certPem;
            key = made.keyPem;
        }
        this.tls = { cert, key, fingerprint: certFingerprint(pemToDer(cert)) };
        return this.tls;
    }

    private savedPort(): number | undefined {
        try {
            const p = (JSON.parse(readFileSync(join(phoneDir(), "listen.json"), "utf-8")) as { port?: unknown }).port;
            return typeof p === "number" && Number.isInteger(p) && p > 0 && p < 65536 ? p : undefined;
        } catch {
            return undefined;
        }
    }

    /** Listens if it isn't: on the port phones were given, or (the first time) the usual one or any free one. */
    private listen(): number {
        if (this.port !== undefined) return this.port;
        const tls = this.certificate();
        const saved = this.savedPort();
        if (saved !== undefined) {
            try {
                this.port = this.o.listener.start(saved, tls);
            } catch {
                // Phones know this port: another one would lose them. Something else has it (another Cavvy on this computer).
                throw new Error(`Port ${saved}, which your phones use, is taken on this computer. Quit the other Cavvy, then try again.`);
            }
        } else {
            try {
                this.port = this.o.listener.start(this.o.port ?? PHONE_PORT, tls);
            } catch {
                this.port = this.o.listener.start(0, tls);
            }
            writeFileSync(join(phoneDir(), "listen.json"), JSON.stringify({ port: this.port }) + "\n", { mode: 0o600 });
        }
        this.o.log(`listening for phones on port ${this.port}`);
        this.relays();
        return this.port;
    }

    /** Stops listening when there's nobody to listen for: no phone, and no code still good. */
    private stopIfIdle() {
        if (this.port === undefined || this.codes.pending() || hasPhones()) return;
        this.relay.stop();
        this.o.listener.stop();
        this.port = undefined;
        this.o.log("stopped listening for phones");
    }

    private namesOnce() {
        this.names ??= (async () => {
            const mac = process.platform === "darwin" ? await output(["/usr/sbin/scutil", "--get", "ComputerName"]) : undefined;
            const local = process.platform === "darwin" ? await output(["/usr/sbin/scutil", "--get", "LocalHostName"]) : undefined;
            return { mac: mac ?? hostname().replace(/\.local$/, ""), ...(local && /^[A-Za-z0-9-]{1,63}$/.test(local) ? { local: `${local}.local` } : {}) };
        })();
        return this.names;
    }

    // -----------------------------------------------------------------------
    // Pairing

    async pair(): Promise<{ url: string; expiresAt: number }> {
        const port = this.listen();
        const tls = this.certificate();
        const { code, expiresAt } = this.codes.make();
        // Once the last code is no good, and no phone is paired, there's no reason to listen.
        if (this.idle) clearTimeout(this.idle);
        this.idle = setTimeout(() => this.stopIfIdle(), Math.max(0, this.codes.lastExpiry() - Date.now()) + 1000);
        const names = await this.namesOnce();
        const hosts = [...lanAddresses(), ...(names.local ? [names.local] : [])];
        const url = `cavvy://pair?v=1&n=${encodeURIComponent(names.mac)}&h=${hosts.map(encodeURIComponent).join(",")}&p=${port}&f=${tls.fingerprint}&c=${code}`;
        return { url, expiresAt };
    }

    /** POST /phone/pair: a code for a token. */
    async redeem(body: unknown): Promise<PairAnswer> {
        if (this.codes.limited()) return { status: 429, body: { error: "Too many tries. Wait a minute, then scan a new code." } };
        const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
        const key = parsePhoneKey(b.key);
        const platform = b.platform === "ios" || b.platform === "android" ? b.platform : undefined;
        if (typeof b.code !== "string" || typeof b.name !== "string" || !key || !platform) return { status: 400, body: { error: "Bad request" } };
        if (!this.codes.take(b.code)) return { status: 401, body: { error: "This code has expired. Show a new one on your Mac." } };
        const { phone, token } = addPhone({ name: cleanPhoneName(b.name), platform, key });
        registerSecret(token, "phone-token");
        const names = await this.namesOnce();
        this.o.log(`paired a phone (${phone.platform})`);
        this.changed();
        for (const e of listServers()) void this.install(phone, e);
        return { status: 200, body: { phone: phone.id, token, mac: { name: names.mac, user: userInfo().username } } };
    }

    /** The phone a connection's token signs in. */
    check(token: string): PhoneEntry | undefined {
        const phone = phoneForToken(token);
        if (!phone) return undefined;
        registerSecret(token, "phone-token");
        updatePhone(phone.id, (p) => (p.lastSeen = Date.now()));
        return phone;
    }

    /** A phone connected or went: windows that list phones show it. */
    changed() {
        this.send((c) => c.phone === undefined, { type: "phones.changed" });
    }

    private send(to: (c: EngineClient) => boolean, ev: ServerEvent) {
        for (const c of this.o.clients()) if (to(c)) c.send(ev);
    }

    // -----------------------------------------------------------------------
    // What windows ask

    list(): { phones: PhoneInfo[] } {
        this.cleanUp();
        return {
            phones: listPhones().map((p) => ({ id: p.id, name: p.name, platform: p.platform, addedAt: p.addedAt, ...(p.lastSeen ? { lastSeen: p.lastSeen } : {}), connected: this.o.listener.connections(p.id) > 0 })),
        };
    }

    remove(id: string) {
        const servers = listServers();
        const phone = removePhoneEntry(id, servers.map((s) => s.name));
        if (!phone) return;
        this.o.listener.drop(id);
        this.o.log("removed a phone");
        this.changed();
        this.relays();
        for (const e of servers) {
            removePhonesFrom(e, [id])
                .then(() => goneFrom(id, e.name))
                .catch((err) => this.o.log(`phones: ${e.name}: ${(err as Error).message}`));
        }
        this.stopIfIdle();
    }

    /** Keys of removed phones still on servers: taken off now, when those servers can be reached (at most every few minutes). */
    private cleanUp() {
        const now = Date.now();
        if (now - this.goneAt < 5 * 60_000) return;
        this.goneAt = now;
        for (const g of phonesGone()) {
            for (const name of g.servers) {
                const e = getServer(name);
                if (!e) {
                    goneFrom(g.id, name);
                    continue;
                }
                removePhonesFrom(e, [g.id])
                    .then(() => goneFrom(g.id, name))
                    .catch(() => undefined);
            }
        }
    }

    // -----------------------------------------------------------------------
    // The phone's servers

    private reachOf(e: ServerEntry): Promise<ServerReach> {
        const key = `${e.name}\0${e.destination}\0${e.port ?? ""}\0${e.knownHostsFile ?? ""}`;
        const had = this.reach.get(e.name);
        if (had && had.key === key && Date.now() - had.at < REACH_MS) return had.r;
        const r = serverReach(e).catch((): ServerReach => ({ host: e.destination.slice(e.destination.lastIndexOf("@") + 1), port: e.port ?? 22, user: "", hostKeys: [] }));
        this.reach.set(e.name, { at: Date.now(), key, r });
        return r;
    }

    private async install(phone: Pick<PhoneEntry, "id" | "name" | "key">, e: ServerEntry) {
        const key = `${phone.id}\0${e.name}`;
        if (this.adding.has(key)) return;
        const reach = await this.reachOf(e);
        if (reach.unsupported) return;
        this.adding.add(key);
        this.tried.set(key, Date.now());
        void this.tell(phone.id);
        try {
            await addPhoneTo(e, phone);
            updatePhone(phone.id, (p) => ((p.servers ??= {})[e.name] = { state: "ready", script: phoneScriptHash(), at: Date.now() }));
        } catch (err) {
            const problem = (err as Error).message;
            this.o.log(`phones: ${e.name}: ${problem}`);
            updatePhone(phone.id, (p) => ((p.servers ??= {})[e.name] = { state: "failed", problem, at: Date.now() }));
        } finally {
            this.adding.delete(key);
            this.relays();
            void this.tell(phone.id);
        }
    }

    /** The phone's connections hear its servers as they are now. */
    private async tell(id: string) {
        if (this.o.listener.connections(id) === 0) return;
        const { servers } = await this.servers(id, false);
        this.send((c) => c.phone === id, { type: "phone.servers", servers });
    }

    /**
     * How the phone reaches each server, and whether its key is there. A server it isn't on yet (or whose phone.sh is
     * an older one than this computer's) is set up for it now; one where that failed is tried again after a while.
     */
    async servers(id: string, fix = true): Promise<{ servers: PhoneServer[] }> {
        const phone = getPhone(id);
        if (!phone) return { servers: [] };
        const script = phoneScriptHash();
        const servers = await Promise.all(
            listServers().map(async (e): Promise<PhoneServer> => {
                const r = await this.reachOf(e);
                const base = { name: e.name, host: r.host, port: r.port, user: r.user, hostKeys: r.hostKeys };
                if (r.unsupported) return { ...base, state: "unsupported", problem: r.unsupported };
                if (!r.hostKeys.length) return { ...base, state: "failed", problem: `This computer doesn't know ${e.name}'s key.` };
                const key = `${id}\0${e.name}`;
                if (this.adding.has(key)) return { ...base, state: "adding" };
                const st = phone.servers?.[e.name];
                const again = !st || (st.state === "failed" && Date.now() - (this.tried.get(key) ?? 0) > RETRY_MS) || (st.state === "ready" && st.script !== script);
                if (fix && again) void this.install(phone, e);
                if (st?.state === "ready") return { ...base, state: "ready" };
                if (st?.state === "failed" && !(fix && again)) return { ...base, state: "failed", ...(st.problem ? { problem: st.problem } : {}) };
                return { ...base, state: "adding" };
            }),
        );
        return { servers };
    }

    serverAdded(name: string) {
        const e = getServer(name);
        if (!e) return;
        this.reach.delete(name);
        for (const p of listPhones()) void this.install(p, e);
    }

    serversChanged() {
        this.reach.clear();
        this.relays();
        for (const p of listPhones()) {
            void this.servers(p.id).then(({ servers }) => {
                if (this.o.listener.connections(p.id) > 0) this.send((c) => c.phone === p.id, { type: "phone.servers", servers });
            });
        }
    }

    serverRemoved(e: ServerEntry) {
        this.reach.delete(e.name);
        const ids = listPhones().map((p) => p.id);
        forgetServer(e.name);
        this.relays();
        for (const id of ids) void this.tell(id);
        if (ids.length) removePhonesFrom(e, ids).catch((err) => this.o.log(`phones: ${e.name}: ${(err as Error).message}`));
    }
}
