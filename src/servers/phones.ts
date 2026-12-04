// The phones this computer has paired with (docs/mobile.md): ~/.cavvy/phones.json.
//
// A phone pairs by scanning a code this computer shows (src/server/phone-link.ts).
// It gets a token for this computer's Cavvy, kept here only as its hash, and its
// own SSH key is put on each of the user's servers, limited to what a phone
// does there: run phone.sh (start Cavvy, make a sign-in code) and forward a
// port to Cavvy on that server's loopback. Nothing here is a key of the
// phone's: it keeps its private key, and this file its public half.

import { createHash, randomBytes, timingSafeEqual } from "crypto";
import { existsSync, readFileSync } from "fs";
import { homedir } from "os";
import { join } from "path";
import { cavvyHome } from "../config/paths";
import { writeJson } from "../config/settings";
import { childEnv } from "../util/env";
import { PHONE_ADD, PHONE_REMOVE, phoneConnectScript } from "./service";
import { printable, remoteSh, ssh, sshBin } from "./ssh";
import type { ServerEntry } from "./store";

export type PhonePlatform = "ios" | "android";

/** What one server says about a phone's key there, as last tried. */
export interface PhoneOnServer {
    state: "ready" | "failed";
    problem?: string;
    /** Which phone.sh was put there (its hash): another one is put there when this computer's changes. */
    script?: string;
    at: number;
}

export interface PhoneEntry {
    id: string;
    name: string;
    platform: PhonePlatform;
    /** Its SSH public key, `ssh-ed25519 <base64>`. */
    key: string;
    /** sha256 of its token, hex. The token itself is only on the phone. */
    tokenHash: string;
    addedAt: number;
    lastSeen?: number;
    servers?: Record<string, PhoneOnServer>;
}

/** A phone removed here whose key a server still had when last tried: taken off when it's reached again. */
export interface PhoneGone {
    id: string;
    servers: string[];
}

interface PhonesFile {
    phones?: PhoneEntry[];
    gone?: PhoneGone[];
}

export const phonesFile = () => join(cavvyHome(), "phones.json");
/** Its TLS certificate and key, and the port it listens on (src/server/phone-link.ts). */
export const phoneDir = () => join(cavvyHome(), "phone");

export const PHONE_ID = /^[0-9a-f]{32}$/;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const digest = (s: string) => createHash("sha256").update(s).digest("hex");

function read(): PhonesFile {
    try {
        const d = JSON.parse(readFileSync(phonesFile(), "utf-8")) as PhonesFile;
        const phones = (Array.isArray(d?.phones) ? d.phones : []).filter((p) => p && PHONE_ID.test(p.id) && typeof p.tokenHash === "string" && typeof p.key === "string");
        const gone = (Array.isArray(d?.gone) ? d.gone : []).filter((g) => g && PHONE_ID.test(g.id) && Array.isArray(g.servers));
        return { phones, gone };
    } catch {
        return { phones: [], gone: [] };
    }
}

function write(d: PhonesFile) {
    writeJson(phonesFile(), d, 0o600);
}

export function listPhones(): PhoneEntry[] {
    return read().phones ?? [];
}

export function getPhone(id: string): PhoneEntry | undefined {
    return listPhones().find((p) => p.id === id);
}

export function hasPhones(): boolean {
    return existsSync(phonesFile()) && listPhones().length > 0;
}

/** Changes one phone in the file, read anew: what else changed meanwhile stays. */
export function updatePhone(id: string, change: (p: PhoneEntry) => void) {
    const d = read();
    const p = d.phones?.find((x) => x.id === id);
    if (!p) return;
    change(p);
    write(d);
}

/** The phone a token signs in, if it's one of them. */
export function phoneForToken(token: string): PhoneEntry | undefined {
    if (!TOKEN.test(token)) return undefined;
    const want = Buffer.from(digest(token), "hex");
    return listPhones().find((p) => {
        const have = Buffer.from(p.tokenHash, "hex");
        return have.length === want.length && timingSafeEqual(have, want);
    });
}

/** A phone's name, as it's shown and as servers are told it: letters, digits, spaces and `.-_'`, 40 at most. */
export function cleanPhoneName(v: unknown): string {
    return (
        String(v ?? "")
            .normalize("NFC")
            .replace(/[‘’]/g, "'")
            .replace(/[^\p{L}\p{N} .'_-]/gu, "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 40) || "Phone"
    );
}

/** `ssh-ed25519 <base64>` from an OpenSSH public key line, if it's exactly one Ed25519 key (any comment dropped). */
export function parsePhoneKey(v: unknown): string | undefined {
    if (typeof v !== "string" || v.length > 400) return undefined;
    const m = /^ssh-ed25519 ([A-Za-z0-9+/]{68}) ?(?:[\x21-\x7e ]{0,100})$/.exec(v.trim());
    if (!m) return undefined;
    const blob = Buffer.from(m[1]!, "base64");
    // string "ssh-ed25519", then a string of the key's 32 bytes.
    if (blob.length !== 51 || blob.readUInt32BE(0) !== 11 || blob.subarray(4, 15).toString("latin1") !== "ssh-ed25519" || blob.readUInt32BE(15) !== 32) return undefined;
    return `ssh-ed25519 ${m[1]}`;
}

/**
 * A new phone, or one paired before with the same key (its old token stops working): its id, and the token it
 * signs in with from now on.
 */
export function addPhone(o: { name: string; platform: PhonePlatform; key: string }, now = Date.now()): { phone: PhoneEntry; token: string } {
    const d = read();
    const token = randomBytes(32).toString("base64url");
    const had = d.phones?.find((p) => p.key === o.key);
    const phone: PhoneEntry = had
        ? { ...had, name: o.name, platform: o.platform, tokenHash: digest(token), lastSeen: now }
        : { id: randomBytes(16).toString("hex"), name: o.name, platform: o.platform, key: o.key, tokenHash: digest(token), addedAt: now, servers: {} };
    d.phones = [...(d.phones ?? []).filter((p) => p.id !== phone.id), phone];
    write(d);
    return { phone, token };
}

/** Forgets the phone here. `pending`: the servers whose copy of its key still has to go. */
export function removePhoneEntry(id: string, pending: string[]): PhoneEntry | undefined {
    const d = read();
    const p = d.phones?.find((x) => x.id === id);
    if (!p) return undefined;
    d.phones = d.phones!.filter((x) => x.id !== id);
    if (pending.length) d.gone = [...(d.gone ?? []).filter((g) => g.id !== id), { id, servers: pending }];
    write(d);
    return p;
}

export function phonesGone(): PhoneGone[] {
    return read().gone ?? [];
}

/** That server no longer has the key of phone `id` (or it's no longer a server here). */
export function goneFrom(id: string, server: string) {
    const d = read();
    const g = d.gone?.find((x) => x.id === id);
    if (!g) return;
    g.servers = g.servers.filter((s) => s !== server);
    d.gone = d.gone!.filter((x) => x.servers.length > 0);
    write(d);
}

/** A server that's no longer one of this computer's: nothing is kept about it for any phone. */
export function forgetServer(name: string) {
    const d = read();
    let changed = false;
    for (const p of d.phones ?? []) {
        if (p.servers?.[name]) {
            delete p.servers[name];
            changed = true;
        }
    }
    if (changed) write(d);
}

// ---------------------------------------------------------------------------
// Pairing codes: in memory, each good once, for two minutes.

export const PAIR_CODE_MS = 120_000;
/** Codes that didn't match, in the last minute, before the rest are turned away till it passes. */
const MAX_FAILURES = 20;

export class PairingCodes {
    private codes = new Map<string, number>();
    private failures: number[] = [];

    constructor(private readonly now: () => number = Date.now) {}

    private prune() {
        const t = this.now();
        for (const [c, exp] of this.codes) if (exp <= t) this.codes.delete(c);
        this.failures = this.failures.filter((at) => at > t - 60_000);
    }

    make(): { code: string; expiresAt: number } {
        this.prune();
        // Only the user makes them, from their own window: a handful at most.
        while (this.codes.size >= 8) this.codes.delete(this.codes.keys().next().value!);
        const code = randomBytes(16).toString("base64url");
        const expiresAt = this.now() + PAIR_CODE_MS;
        this.codes.set(code, expiresAt);
        return { code, expiresAt };
    }

    /** Some code is still good. */
    pending(): boolean {
        this.prune();
        return this.codes.size > 0;
    }

    /** When the last good one stops being good (0: none is). */
    lastExpiry(): number {
        this.prune();
        return Math.max(0, ...this.codes.values());
    }

    /** Too many wrong codes lately: none is checked until a minute after the first of them. */
    limited(): boolean {
        this.prune();
        return this.failures.length >= MAX_FAILURES;
    }

    /** Uses the code up, if it's good. A wrong one counts against `limited`. */
    take(code: unknown): boolean {
        this.prune();
        if (typeof code === "string" && code.length <= 64) {
            const given = Buffer.from(code);
            for (const c of this.codes.keys()) {
                const have = Buffer.from(c);
                if (have.length === given.length && timingSafeEqual(have, given)) {
                    this.codes.delete(c);
                    return true;
                }
            }
        }
        this.failures.push(this.now());
        return false;
    }
}

// ---------------------------------------------------------------------------
// The phone's key on a server.

/** The comment that ends a phone's line in authorized_keys: what finds it again. */
export const phoneTag = (id: string) => `cavvy-phone:${id}`;

/**
 * The phone's line in a server's authorized_keys: no shell, no terminal, no agent or X11 forwarding; the one
 * command it may run is phone.sh, and its forwards may only reach that server's own loopback.
 */
export function phoneKeyLine(p: Pick<PhoneEntry, "id" | "name" | "key">): string {
    // Inside the option's quotes and the shell's: plain ASCII only, so nothing in it can end either.
    const label = cleanPhoneName(p.name).replace(/[^A-Za-z0-9 ._-]/g, "").trim() || "Phone";
    return `restrict,port-forwarding,permitopen="127.0.0.1:*",command="sh .cavvy/server/phone.sh ${p.id} '${label}'" ${p.key} ${phoneTag(p.id)}`;
}

/** Which phone.sh this computer would put on a server now: a server with another one is given this. */
export const phoneScriptHash = () => digest(phoneConnectScript()).slice(0, 16);

/** Puts the phone's key (and phone.sh) on the server. Throws why not, in words for the user. */
export async function addPhoneTo(e: ServerEntry, p: Pick<PhoneEntry, "id" | "name" | "key">, signal?: AbortSignal): Promise<void> {
    const r = await ssh(e, remoteSh(PHONE_ADD, [phoneConnectScript(), phoneKeyLine(p), phoneTag(p.id)]), { timeoutMs: 30_000, signal });
    if (r.code === 0 && /^phone=ok$/m.test(r.stdout)) return;
    const said = printable(r.stderr.trim().split("\n").at(-1) ?? "", 200);
    throw new Error(r.code === 4 ? `Couldn't add this phone's key on ${e.name}${said ? `: ${said}` : "."}` : `Couldn't set ${e.name} up for this phone${said ? `: ${said}` : "."}`);
}

/** Takes the phones' keys off the server, and their sign-ins out of its Cavvy. */
export async function removePhonesFrom(e: ServerEntry, ids: string[], signal?: AbortSignal): Promise<void> {
    const good = ids.filter((id) => PHONE_ID.test(id));
    if (!good.length) return;
    const r = await ssh(e, remoteSh(PHONE_REMOVE, good), { timeoutMs: 30_000, signal });
    if (r.code !== 0 || !/^phone=ok$/m.test(r.stdout)) throw new Error(`Couldn't remove the phone's key on ${e.name}.`);
}

// ---------------------------------------------------------------------------
// How a phone reaches a server itself.

export interface ServerReach {
    host: string;
    port: number;
    user: string;
    /** Its host keys as ssh keeps them here: `ssh-ed25519 AAAA…`. */
    hostKeys: string[];
    /** The phone can't reach it this way (a jump host). */
    unsupported?: string;
}

const expand = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);

async function run(argv: string[], timeoutMs = 10_000): Promise<{ code: number; out: string }> {
    try {
        const proc = Bun.spawn(argv, { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: childEnv() });
        const timer = setTimeout(() => proc.kill(), timeoutMs);
        const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
        clearTimeout(timer);
        return { code, out };
    } catch {
        return { code: -1, out: "" };
    }
}

/** What ssh would do for this server (`ssh -G`), each setting's values. */
async function sshSettings(e: ServerEntry): Promise<Map<string, string[]>> {
    const out = new Map<string, string[]>();
    const r = await run([sshBin(), "-G", ...(e.port ? ["-p", String(e.port)] : []), "--", e.destination]);
    for (const raw of r.out.split("\n")) {
        const line = raw.trim();
        const i = line.indexOf(" ");
        if (i <= 0) continue;
        const key = line.slice(0, i).toLowerCase();
        out.set(key, [...(out.get(key) ?? []), line.slice(i + 1).trim()]);
    }
    return out;
}

/** `type base64` of each key known for `name` in `file`, as `ssh-keygen -F` finds it (hashed names too). */
async function knownKeys(name: string, file: string): Promise<string[]> {
    const keygen = Bun.which("ssh-keygen", { PATH: process.env.PATH ?? "" });
    if (!keygen || !existsSync(file)) return [];
    const r = await run([keygen, "-F", name, "-f", file]);
    const keys: string[] = [];
    for (const raw of r.out.split("\n")) {
        const line = raw.trim();
        if (!line || line.startsWith("#") || line.startsWith("@")) continue;
        const parts = line.split(/\s+/);
        if (parts.length >= 3 && /^(ssh-|ecdsa-|sk-)/.test(parts[1]!) && /^[A-Za-z0-9+/]+=*$/.test(parts[2]!)) keys.push(`${parts[1]} ${parts[2]}`);
    }
    return keys;
}

/** Where the server is for a phone: its address, port, user and host keys, as ssh here resolves them. */
export async function serverReach(e: ServerEntry): Promise<ServerReach> {
    const cfg = await sshSettings(e);
    const one = (k: string) => {
        const v = cfg.get(k)?.[0];
        return v && v !== "none" ? v : undefined;
    };
    const host = one("hostname") ?? e.destination.slice(e.destination.lastIndexOf("@") + 1);
    const port = Number(one("port") ?? e.port ?? 22) || 22;
    const user = one("user") ?? (e.destination.includes("@") ? e.destination.slice(0, e.destination.lastIndexOf("@")) : "");
    const alias = one("hostkeyalias");
    const name = alias ?? (port !== 22 ? `[${host}]:${port}` : host);
    const files = e.knownHostsFile ? [expand(e.knownHostsFile)] : (cfg.get("userknownhostsfile")?.[0] ?? "~/.ssh/known_hosts").split(/\s+/).filter((f) => f && f !== "/dev/null" && f !== "none").map(expand);
    const hostKeys = [...new Set((await Promise.all(files.map((f) => knownKeys(name, f)))).flat())];
    const through = one("proxyjump") ?? one("proxycommand");
    return { host, port, user, hostKeys, ...(through ? { unsupported: "Reached through another host" } : {}) };
}
