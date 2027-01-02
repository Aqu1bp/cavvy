// This machine's end of the connection from its owner's phones (docs/mobile.md).
//
// Whoever this lets in can run commands as the user, so:
//   - a phone is let in by its key alone: one in the list (store.ts), proven in the handshake. Nothing it says counts;
//   - it gets on the list by a pairing code shown on this machine's screen (good once, for two minutes), or by the
//     user's own computer, already signed in here, naming it (`allow`);
//   - nothing listens unless there's a phone to listen for: a code on screen (or two minutes gone), or one on the list;
//   - what a phone reaches is this Cavvy's own port, with a sign-in made for that connection and gone with it; and,
//     asked for by name, a port on this machine's loopback, as its browser and the user's own programs reach.
//
// A connection carries streams. Each opens with one line of JSON saying what it's for, answered with one; after an
// `ok` to "cavvy" or "port", its bytes are that port's.

import { randomBytes, timingSafeEqual } from "crypto";
import type { Socket } from "bun";
import { forgetFreshSecret, registerFreshSecret } from "../util/redact";
import type { Introductions } from "./introduce";
import { loadIroh, type BiStream, type Connection, type Endpoint, type Iroh } from "./native";
import { claimKey, machineKey, releaseKey, MAX_PHONES, noteRemoved, phoneName, PHONE_ID, readPhones, wasRemoved, without, writePhones, type Phone } from "./store";

/** What a paired phone connects as, and what one with a code does. A change that breaks one that's out gets a new name. */
export const LINK_ALPN = "cavvy/link/1";
export const PAIR_ALPN = "cavvy/pair/1";
const CODE_TTL_MS = 120_000;
const REST_MS = 2 * 60_000;
/** Wrong codes in a row that end the one on screen. */
const MAX_WRONG = 5;
const MAX_LINE = 4096;
/** What the first line of a stream is waited for, and a connection's handshake. */
const LINE_MS = 15_000;
/** Streams a phone may have open at once: its window, its picture stream, and pages' requests to a port. */
const MAX_STREAMS = 128;
/** From a phone's window being on a new connection until the one it left is ended. */
const REPLACED_MS = 4000;
const MAX_CONNECTIONS = 64;
/** Sign-ins one connection may hold: it asks for one each time its window connects again. */
const MAX_TOKENS = 16;
const CHUNK = 64 * 1024;
/** What waits here for a phone's slow link before this machine's end is read no further. */
const HIGH_WATER = 1024 * 1024;

const enc = new TextEncoder();
const dec = new TextDecoder();

/** Where a machine is found: what a code and an introduction carry. */
export interface MachineAddress {
    /** Its public key. */
    id: string;
    relay?: string;
}

/** A machine as a phone lists it. */
export interface MachineCard extends MachineAddress {
    name: string;
    /** "darwin", "linux": its icon. */
    platform: string;
}

export interface LinkHost {
    /** This Cavvy's own port, and the address it's on (loopback's when not said). */
    port: () => number;
    address?: string;
    /** What this machine is called. */
    name: () => string | Promise<string>;
    /** The user's other machines, introduced to `phone`: their Cavvy lets it in (introduce.ts). */
    introduce?: (phone: Phone) => Promise<Introductions>;
    /** Cuts the connections that signed in as `phone`. */
    dropped: (phone: string) => void;
    /** The list, a code or who's connected changed. */
    changed?: () => void;
    log?: (msg: string) => void;
}

/** Test seams: no relay, no lookup of others by key. */
export interface LinkOptions {
    iroh?: Iroh;
    local?: boolean;
    now?: () => number;
    /** Tests shorten it (REPLACED_MS). */
    replacedMs?: number;
}

export interface PairingCode {
    /** What the QR says. */
    url: string;
    expiresAt: number;
}

export interface LinkState {
    phones: (Phone & { connected: boolean })[];
    code?: PairingCode;
}

type Head = { open: "hello" } | { open: "speech"; peer: string } | { open: "cavvy"; pictures?: boolean; chat?: boolean; token?: string } | { open: "port"; port: number } | { open: "machines" };

const same = (a: string, b: string) => {
    const x = Buffer.from(a);
    const y = Buffer.from(b);
    return x.length === y.length && timingSafeEqual(x, y);
};

/** The first line of a stream, and the bytes that came with it after. */
async function firstLine(s: BiStream): Promise<{ line: string; rest: Uint8Array }> {
    let got: Uint8Array = new Uint8Array(0);
    for (;;) {
        const d = await s.recv.read(MAX_LINE);
        if (!d.length) throw new Error("ended early");
        const all: Uint8Array = new Uint8Array(got.length + d.length);
        all.set(got);
        all.set(d, got.length);
        got = all;
        const at = got.indexOf(10);
        if (at >= 0) return { line: dec.decode(got.subarray(0, at)), rest: got.subarray(at + 1) };
        if (got.length >= MAX_LINE) throw new Error("too long a line");
    }
}

function within<T>(p: Promise<T>, ms: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout>;
    return Promise.race([p, new Promise<never>((_, no) => (timer = setTimeout(() => no(new Error("no answer in time")), ms)))]).finally(() => clearTimeout(timer));
}

/** A machine's name as its code carries it: a long one would make more squares than a code has. */
function codeName(name: string): string {
    let n = [...name];
    while (encodeURIComponent(n.join("")).length > 150) n = n.slice(0, -1);
    return n.join("");
}
const say = (s: BiStream, v: unknown) => s.send.writeAll(enc.encode(JSON.stringify(v) + "\n"));

export class PhoneLink {
    private ep?: Endpoint;
    private opening?: Promise<Endpoint>;
    private stopped = false;
    private phones: Phone[];
    private code?: { secret: string; expiresAt: number; wrong: number; timer: ReturnType<typeof setTimeout> };
    private conns = new Map<Connection, string>();
    /** Sign-ins handed out, by token: the phone's, good while the connection it came over is up. */
    private tokens = new Map<string, { phone: string; conn: Connection }>();
    private readonly iroh: () => Iroh;
    private readonly now: () => number;

    constructor(
        private readonly host: LinkHost,
        private readonly o: LinkOptions = {},
    ) {
        this.iroh = () => o.iroh ?? loadIroh();
        this.now = o.now ?? Date.now;
        this.phones = readPhones();
    }

    /** Listens if there's a phone to listen for. What stops it (the Cavvy before this one still closing) is tried again until it passes. */
    async start(tries = 0): Promise<void> {
        if (!this.opening) this.phones = readPhones();
        if (!this.phones.length || this.stopped) return;
        try {
            await this.endpoint();
        } catch (e) {
            if (!tries) this.host.log?.(`phones: ${(e as Error).message}`);
            const timer = setTimeout(() => void this.start(tries + 1), Math.min(60_000, 2000 * 2 ** Math.min(tries, 5)));
            (timer as { unref?: () => void }).unref?.();
        }
    }

    async stop(): Promise<void> {
        this.stopped = true;
        clearTimeout(this.restTimer);
        this.endCode();
        await this.close();
    }

    private async close() {
        const ep = this.ep ?? (await this.opening?.catch(() => undefined));
        this.ep = this.opening = undefined;
        for (const c of [...this.conns.keys()]) this.hangUp(c, "stopped");
        await ep?.close().catch(() => undefined);
        if (ep) releaseKey();
    }

    private hangUp(c: Connection, why: string) {
        if (this.speaking?.owner === c) this.speaking.stop.abort();
        try {
            c.close(1n, enc.encode(why));
        } catch {
            // gone already
        }
    }

    private endpoint(): Promise<Endpoint> {
        if (this.stopped) return Promise.reject(new Error("Cavvy is closing."));
        return (this.opening ??= (async () => {
            // One Cavvy at a time has this machine's key on the network: two would each take the other's phones away.
            claimKey();
            // The list as that Cavvy left it, not as it was when this one started: a phone removed meanwhile stays out.
            this.phones = readPhones();
            const iroh = this.iroh();
            const b = iroh.Endpoint.builder();
            if (this.o.local) {
                iroh.presetN0DisableRelay(b);
                b.bindAddr("127.0.0.1:0");
            } else iroh.presetN0(b);
            // Relays of the user's own, when they run some: "https://relay.example.com", comma separated.
            const own = process.env.CAVVY_RELAYS?.split(",").map((u) => u.trim()).filter((u) => /^https?:\/\//.test(u));
            if (own?.length && !this.o.local) b.relayMode(iroh.RelayMode.customFromUrls(own));
            b.secretKey(machineKey());
            b.alpns([enc.encode(LINK_ALPN), enc.encode(PAIR_ALPN)]);
            const ep = await b.bind();
            if (this.stopped) {
                await ep.close().catch(() => undefined);
                throw new Error("Cavvy is closing.");
            }
            this.ep = ep;
            void this.accept(ep);
            return ep;
        })().catch((e) => {
            this.opening = undefined;
            releaseKey();
            throw e;
        }));
    }

    private restTimer?: ReturnType<typeof setTimeout>;
    /** Nobody left to listen for: it stops listening, a while on. A phone that scans a code just gone is told so, not left trying. */
    private restIfIdle() {
        if (this.phones.length || this.code || !this.opening) {
            clearTimeout(this.restTimer);
            this.restTimer = undefined;
            return;
        }
        // Once: someone trying codes doesn't keep it listening.
        if (this.restTimer) return;
        this.restTimer = setTimeout(() => {
            this.restTimer = undefined;
            if (!this.phones.length && !this.code) void this.close();
        }, REST_MS);
        (this.restTimer as { unref?: () => void }).unref?.();
    }

    private async accept(ep: Endpoint) {
        while (this.ep === ep) {
            const incoming = await ep.acceptNext().catch(() => null);
            if (!incoming) return;
            if (this.conns.size >= MAX_CONNECTIONS) {
                void incoming.refuse().catch(() => undefined);
                continue;
            }
            void (async () => {
                // One that never becomes a connection isn't worth a line: a relay's late answer to this machine's own
                // question about its address comes in as one, every few seconds.
                const c = await within(incoming.accept().then((a) => a.connect()), LINE_MS).catch(() => undefined);
                if (!c) return;
                if (dec.decode(c.alpn()) === PAIR_ALPN) await this.pairing(c);
                else await this.serve(c);
            })().catch((e) => this.host.log?.(`phone link: ${(e as Error).message}`));
        }
    }

    // -----------------------------------------------------------------------
    // Pairing.

    /** Where this machine is, for a phone to find it: once a relay is known, or a moment on without one. */
    async address(): Promise<MachineAddress> {
        const ep = await this.endpoint();
        if (!this.o.local && !ep.addr().relayUrl()) await within(ep.online(), 6000).catch(() => undefined);
        const relay = ep.addr().relayUrl();
        return { id: ep.id().toString(), ...(relay ? { relay } : {}) };
    }

    /** Where it listens on this network (tests, which have no relay and no lookup). */
    async direct(): Promise<string[]> {
        const ep = await this.endpoint();
        return ep.addr().directAddresses();
    }

    /** A new code to show, in the place of any before it. */
    async showCode(): Promise<PairingCode> {
        // An old wait to stop listening doesn't end while this one is getting ready.
        clearTimeout(this.restTimer);
        this.restTimer = undefined;
        const at = await this.address().catch((e) => {
            this.restIfIdle();
            throw e;
        });
        const name = await this.host.name();
        this.endCode();
        const secret = randomBytes(20).toString("base64url");
        const expiresAt = this.now() + CODE_TTL_MS;
        const timer = setTimeout(() => {
            this.endCode();
            this.restIfIdle();
            this.host.changed?.();
        }, CODE_TTL_MS);
        (timer as { unref?: () => void }).unref?.();
        this.code = { secret, expiresAt, wrong: 0, timer };
        registerFreshSecret(secret, "pairing-code");
        this.codeUrl = `cavvy://pair?${new URLSearchParams({ m: at.id, ...(at.relay ? { r: at.relay } : {}), c: secret, n: codeName(name) })}`;
        this.host.changed?.();
        return { url: this.codeUrl, expiresAt };
    }
    private codeUrl = "";

    /** The code comes off the screen. */
    hideCode() {
        this.endCode();
        this.restIfIdle();
        this.host.changed?.();
    }

    private endCode() {
        if (!this.code) return;
        clearTimeout(this.code.timer);
        forgetFreshSecret(this.code.secret);
        this.code = undefined;
        this.codeUrl = "";
    }

    private takeCode(given: string): boolean {
        const c = this.code;
        if (!c || c.expiresAt < this.now()) return false;
        if (same(c.secret, given)) {
            // Once: before anything else is waited for.
            this.endCode();
            return true;
        }
        if (++c.wrong >= MAX_WRONG) {
            this.endCode();
            this.host.changed?.();
        }
        return false;
    }

    private async pairing(c: Connection) {
        const id = c.remoteId().toString();
        try {
            const s = await within(c.acceptBi(), LINE_MS);
            const { line } = await within(firstLine(s), LINE_MS);
            const ask = JSON.parse(line) as { code?: unknown; name?: unknown };
            if (!PHONE_ID.test(id) || typeof ask.code !== "string" || !this.takeCode(ask.code)) {
                await say(s, { ok: false, why: "expired" });
            } else {
                let phone: Phone | undefined;
                try {
                    phone = this.add(id, phoneName(ask.name), { at: this.now() });
                } catch (e) {
                    this.host.log?.(`phone link: ${(e as Error).message}`);
                    // Its code is used: this machine's screen doesn't go on showing it.
                    this.host.changed?.();
                }
                await say(s, phone ? { ok: true, machine: await this.card() } : { ok: false, why: this.full(id) ? "full" : "failed" });
                if (phone) this.host.log?.(`paired with ${phone.name}`);
            }
            await s.send.finish();
            // Until it has read that (it closes): closing now could drop it on the way.
            await within(c.closed(), 5000).catch(() => undefined);
        } finally {
            this.hangUp(c, "done");
            this.restIfIdle();
        }
    }

    private async card(): Promise<MachineCard> {
        return { ...(await this.address()), name: await this.host.name(), platform: process.platform };
    }

    private full = (id: string) => this.phones.filter((p) => p.id !== id).length >= MAX_PHONES;

    /** `at`: it paired here just now, whether or not it was in before. `by`: a computer of the user's has it let in. */
    private add(id: string, name: string, how: { at?: number; by?: Record<string, number> }): Phone {
        const had = this.phones.find((p) => p.id === id);
        const by = { ...had?.by, ...how.by };
        const phone: Phone = {
            id,
            name,
            addedAt: how.at ?? had?.addedAt ?? this.now(),
            ...(had?.seenAt ? { seenAt: had.seenAt } : {}),
            ...(Object.keys(by).length ? { by } : {}),
            ...(!how.by || had?.here || (had && !had.by) ? { here: true } : {}),
        };
        if (this.full(id)) throw new Error("Too many phones are paired. Remove one first.");
        this.keep([...this.phones.filter((p) => p.id !== id), phone]);
        return phone;
    }

    /**
     * Changes the list, by the Cavvy that lets phones in by it: another one open on this machine has it in memory, and
     * would go on letting in one removed here. Throws when there's another.
     */
    private owning<T>(change: () => T): T {
        if (this.opening) return change();
        claimKey();
        try {
            this.phones = readPhones();
            return change();
        } finally {
            releaseKey();
        }
    }

    private keep(phones: Phone[]) {
        // Written first: one that couldn't be isn't let in until the next restart and then forgotten.
        writePhones(phones);
        this.phones = phones;
        this.host.changed?.();
    }

    /**
     * Lets a phone in that the user paired with their own computer (`by`, `pairedAt`): it's signed in here, and says so.
     * Not one that was removed here since: that takes pairing it again.
     */
    async allow(phone: { id: string; name: string }, by?: { machine: string; pairedAt: number }): Promise<MachineCard> {
        if (!PHONE_ID.test(phone.id)) throw new Error("That isn't a phone's key.");
        this.owning(() => {
            const gone = by && wasRemoved(phone.id, by.machine, by.pairedAt);
            if (gone && !this.phones.some((p) => p.id === phone.id)) throw Object.assign(new Error("That phone was removed here."), { code: "removed" });
            if (!gone) this.add(phone.id, phoneName(phone.name), by ? { by: { [by.machine]: by.pairedAt } } : {});
        });
        return this.card();
    }

    /** A phone is no longer let in, and what it has open here is cut now. `first`: done just before, once the list is this Cavvy's to change. */
    remove(id: string, first?: () => void) {
        this.owning(() => {
            first?.();
            const phone = this.phones.find((p) => p.id === id);
            try {
                if (phone) noteRemoved(phone);
            } finally {
                this.keep(this.phones.filter((p) => p.id !== id));
                this.cut(id);
            }
        });
    }

    /** The user's computer `machine` is signed out of this server: the phones only it had let in go too. */
    machineGone(machine: string) {
        this.owning(() => {
            const left = without(this.phones, machine);
            const gone = this.phones.filter((p) => !left.some((l) => l.id === p.id));
            // None was its: nothing to write.
            if (!this.phones.some((p) => p.by?.[machine] !== undefined)) return;
            try {
                this.keep(left);
            } finally {
                // Out now even if it can't be written (which is said).
                this.phones = left;
                for (const p of gone) this.cut(p.id);
            }
        });
    }

    private cut(id: string) {
        for (const [c, phone] of [...this.conns]) if (phone === id) this.hangUp(c, "removed");
        for (const [t, g] of [...this.tokens]) if (g.phone === id) this.dropToken(t);
        this.host.dropped(id);
        this.restIfIdle();
    }

    /** A phone on the list. */
    phone(id: string): Phone | undefined {
        return this.phones.find((p) => p.id === id);
    }

    state(): LinkState {
        const up = new Set(this.conns.values());
        const code = this.code && this.code.expiresAt > this.now() ? { url: this.codeUrl, expiresAt: this.code.expiresAt } : undefined;
        const phones = this.opening ? this.phones : readPhones();
        return { phones: phones.map(({ by: _, here: __, ...p }) => ({ ...p, connected: up.has(p.id) })), ...(code ? { code } : {}) };
    }

    // -----------------------------------------------------------------------
    // Sign-ins: what the server asks of a connection to it.

    /** Which phone a token signs in, while the connection it was made for is up. */
    check(token: string): { machine: string } | undefined {
        const g = /^[0-9a-f]{64}$/.test(token) ? this.tokens.get(token) : undefined;
        return g && { machine: g.phone };
    }

    /** A sign-in for what `phone` opens over `c`: made here, or one it made itself. */
    private admit(token: string, phone: string, c: Connection) {
        const had = this.tokens.get(token);
        if (had && had.phone !== phone) throw new Error("another's");
        const old = [...this.tokens].filter(([, g]) => g.conn === c);
        if (!had && old.length >= MAX_TOKENS) this.dropToken(old[0]![0]);
        if (!had) registerFreshSecret(token, "phone");
        this.tokens.set(token, { phone, conn: c });
    }

    private dropToken(t: string) {
        forgetFreshSecret(t);
        this.tokens.delete(t);
    }

    // -----------------------------------------------------------------------
    // A paired phone's connection.

    private async serve(c: Connection) {
        const id = c.remoteId().toString();
        const phone = this.phones.find((p) => p.id === id);
        if (!phone) return this.hangUp(c, "unknown");
        c.setMaxConcurrentBiStreams(BigInt(MAX_STREAMS));
        this.conns.set(c, id);
        void c.closed().catch(() => "").then(() => {
            this.conns.delete(c);
            if (this.speaking?.owner === c) this.speaking.stop.abort();
            for (const [t, g] of [...this.tokens]) if (g.conn === c) this.dropToken(t);
            this.host.changed?.();
        });
        try {
            this.keep(this.phones.map((p) => (p.id === id ? { ...p, seenAt: this.now() } : p)));
        } catch (e) {
            // A full disk: when it was last here isn't worth turning it away for.
            this.host.log?.(`phone link: ${(e as Error).message}`);
        }
        for (;;) {
            let s: BiStream;
            try {
                s = await c.acceptBi();
            } catch {
                return;
            }
            void this.stream(c, id, s).catch(() => {
                void s.send.reset(1n).catch(() => undefined);
                void s.recv.stop(1n).catch(() => undefined);
            });
        }
    }

    /** The connections that have (had) a phone's window on them. */
    private windows = new WeakSet<Connection>();

    /**
     * A phone's window is on `c` now. An app has one, so what an earlier connection of its still has is left from a line
     * that went away or an app that was closed, which say no goodbye: for up to half a minute it would still count as a
     * window that watches a page. Not at once: the new window first says again what only it knows (that a draft is being
     * written). One that never had a window is left alone: an app may ask for a sign-in on one and use it on the next.
     */
    private windowOn(c: Connection, phone: string) {
        this.windows.add(c);
        const had: Connection[] = [];
        // In the order they came: what's late on an old one ends none after it.
        for (const [old, of] of this.conns) {
            if (old === c) break;
            if (of === phone && this.windows.has(old)) had.push(old);
        }
        if (!had.length) return;
        setTimeout(() => {
            // Gone itself meanwhile: the one after it sees to them.
            if (this.conns.has(c)) for (const old of had) if (this.conns.has(old)) this.hangUp(old, "replaced");
        }, this.o.replacedMs ?? REPLACED_MS).unref?.();
    }

    private speech?: { folder: string; activity: (busy: boolean) => void };
    private speaking?: { owner: Connection; stop: AbortController };

    /** Only the local desktop process can turn sharing on. No RPC sets a folder. */
    shareSpeech(folder: string | undefined, activity: (busy: boolean) => void) {
        this.speaking?.stop.abort();
        this.speech = folder ? { folder, activity } : undefined;
    }

    private async stream(c: Connection, phone: string, s: BiStream) {
        const { line, rest } = await within(firstLine(s), LINE_MS);
        const head = JSON.parse(line) as Head;
        // Removed while this was on its way.
        if (this.conns.get(c) !== phone || !this.phones.some((p) => p.id === phone)) throw new Error("removed");
        switch (head.open) {
            case "speech": {
                const sharing = this.speech, device = this.phone(phone);
                if (!sharing || !device || (device.by && !device.here) || rest.length || typeof head.peer !== "string" || !PHONE_ID.test(head.peer)) {
                    return refuse(s, "unavailable");
                }
                if (this.speaking) return refuse(s, "busy");
                const stop = new AbortController();
                this.speaking = { owner: c, stop };
                sharing.activity(true);
                try {
                    const { directSpeech } = await import("./speech");
                    await directSpeech({
                        iroh: this.iroh(), peer: head.peer, folder: sharing.folder, stop, local: this.o.local,
                        offer: async (value) => {
                            await say(s, value);
                            await s.send.finish();
                        },
                    });
                } finally {
                    this.speaking = undefined;
                    sharing.activity(false);
                }
                return;
            }
            case "hello": {
                const token = randomBytes(32).toString("hex");
                this.admit(token, phone, c);
                // `brings`: a sign-in the phone makes is taken with what it's for ("cavvy" below), so it needn't ask first.
                await say(s, { ok: true, token, brings: true, machine: await this.card() });
                return s.send.finish();
            }
            case "machines": {
                const who = this.phones.find((p) => p.id === phone)!;
                await say(s, { ok: true, ...((await this.host.introduce?.(who)) ?? { machines: [], names: [], waiting: [] }) });
                return s.send.finish();
            }
            case "cavvy": {
                // Its key has said who it is: the sign-in it brings saves it a round trip for one of ours.
                const brought = typeof head.token === "string" && /^[0-9a-f]{64}$/.test(head.token) ? head.token : undefined;
                if (brought) this.admit(brought, phone, c);
                if (head.pictures !== true) this.windowOn(c, phone);
                // Pictures give way: an answer or a list isn't to wait in line behind them.
                if (head.pictures === true) await s.send.setPriority(-1);
                // A tap can arrive while the rest of a large list is already on its way.
                // Let a short first reply through. A long one shares the line with the list.
                const chat = head.chat === true && head.pictures !== true;
                if (chat) await s.send.setPriority(1);
                return splice(s, this.host.port(), rest, [this.host.address ?? "127.0.0.1"], brought ? { ok: true, in: true } : undefined, chat ? 16 * 1024 : 0);
            }
            case "port": {
                const port = Number(head.port);
                if (!Number.isInteger(port) || port < 1 || port > 65535) return refuse(s, "That isn't a port.");
                return splice(s, port, rest, ["127.0.0.1", "::1"]);
            }
            default:
                return refuse(s, "This machine's Cavvy is older than the app. Update it.");
        }
    }
}

async function refuse(s: BiStream, why: string) {
    await say(s, { ok: false, why });
    await s.send.finish();
}

/** A stream and a port on this machine's loopback, each the other's bytes until both are done. */
async function splice(s: BiStream, port: number, first: Uint8Array, addresses: string[], ok: object = { ok: true }, priorityBytes = 0): Promise<void> {
    let over!: () => void;
    const ended = new Promise<void>((r) => (over = r));
    /** Bytes on their way out to the phone, and what's told once the socket takes more. */
    let open!: () => void;
    let out = new Promise<void>((r) => (open = r));
    let queued = 0;
    let drained: (() => void) | undefined;
    const connect = (hostname: string) =>
        Bun.connect({
            hostname,
            port,
            allowHalfOpen: true,
            socket: {
                data(k, d) {
                    const copy = new Uint8Array(d);
                    queued += copy.length;
                    if (queued > HIGH_WATER) k.pause();
                    if (priorityBytes > 0) {
                        priorityBytes -= copy.length;
                        if (priorityBytes <= 0) out = out.then(() => s.send.setPriority(0));
                    }
                    out = out.then(() => s.send.writeAll(copy)).then(
                        () => {
                            queued -= copy.length;
                            if (queued <= HIGH_WATER / 2) k.resume();
                        },
                        () => void k.terminate(),
                    );
                },
                drain: () => drained?.(),
                end: () => void (out = out.then(() => s.send.finish()).catch(() => undefined)),
                close: () => {
                    drained?.();
                    void out.then(() => s.send.finish()).catch(() => undefined).finally(over);
                },
                error: () => undefined,
            },
        });
    let sock: Socket | undefined;
    // A dev server may be on only one of the two.
    for (const at of addresses) if ((sock = await connect(at).catch(() => undefined))) break;
    if (!sock) return refuse(s, `Nothing is listening on port ${port}.`);
    const write = async (d: Uint8Array) => {
        for (let at = 0; at < d.length; ) {
            const n = sock.write(d, at, d.length - at);
            if (n < 0) throw new Error("closed");
            at += n;
            if (at < d.length) await Promise.race([new Promise<void>((r) => (drained = r)), ended]);
        }
    };
    try {
        // A port that speaks first waits for this.
        await say(s, ok).finally(open);
        if (first.length) await write(first);
        for (;;) {
            const d = await s.recv.read(CHUNK);
            if (!d.length) break;
            await write(d);
        }
        sock.end();
    } catch {
        // The phone's connection went, or this machine's end did.
        sock.terminate();
    }
    await ended;
}
