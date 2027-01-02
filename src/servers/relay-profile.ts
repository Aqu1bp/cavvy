// The transport token can reach sshd, so keep it with the machine's other
// server keys. Only the digest travels in the authenticated SSH command.
import { chmodSync, readFileSync, rmSync, writeFileSync } from "fs";
import { randomBytes } from "crypto";
import { join } from "path";
import { ensureDir } from "../config/paths";
import { serverKeysDir } from "./keys";
import { REMOTE_DIR } from "./remote";
import { relayTarget, remoteSh, ssh } from "./ssh";
import { relayDigest, type SshRoute } from "./ssh-transport";
import { getServer, requireServer, saveServer, ServerError, thisDesktop, type ServerEntry } from "./store";

const profile = (ref: string) => {
    if (!/^[0-9a-f]{32}$/.test(ref)) throw new ServerError("Invalid relay reference.");
    return join(serverKeysDir(), `${ref}.relay`);
};

export interface RelayProfile {
    machine: string;
    token: string;
    route: SshRoute;
}

function validRoute(route: SshRoute) {
    if (!route || typeof route.id !== "string" || !/^[0-9a-f]{64}$/.test(route.id)) return false;
    if (route.local !== undefined) {
        return !Bun.isStandaloneExecutable && process.env.CAVVY_TEST_SSH_RELAY === "local" &&
            typeof route.local === "string" && /^127\.0\.0\.1:\d{1,5}$/.test(route.local) && !route.relay;
    }
    if (typeof route.relay !== "string" || route.relay.length > 2048) return false;
    try {
        const u = new URL(route.relay);
        return u.protocol === "https:" && !u.username && !u.password && !u.search && !u.hash;
    } catch {
        return false;
    }
}

export function readRelay(ref: string): RelayProfile | undefined {
    try {
        const p: RelayProfile = JSON.parse(readFileSync(profile(ref), "utf8"));
        if (typeof p.machine === "string" && typeof p.token === "string" && /^[a-f0-9]{32}$/.test(p.machine) && /^[a-f0-9]{64}$/.test(p.token) && validRoute(p.route)) return p;
    } catch { /* removed or unreadable */ }
}

export function forgetRelay(e: ServerEntry) {
    if (e.sshRelay) rmSync(profile(e.sshRelay), { force: true });
}

/** A desktop which stopped using a relay mustn't keep an unreachable
 * grant alive just by making ordinary SSH connections to that server. */
export function renewal(ref: string, machine: string) {
    const p = readRelay(ref);
    return p?.machine === machine ? relayDigest(p.token) : "";
}

const CONTROL = `bin="${REMOTE_DIR}/current/cavvy"
[ -x "$bin" ] || exit 46
exec "$bin" host relay "$@"`;

async function request(entry: ServerEntry, args: string[]) {
    const r = await ssh(entry, remoteSh(CONTROL, args), { timeoutMs: 20_000 });
    const answer = r.stdout.split("\n").find((l) => l.startsWith("relay="))?.slice(6).trim();
    if (r.code || !answer) throw new ServerError(`Couldn't configure the SSH relay on ${entry.name}. Check that Cavvy there is up to date and can reach a relay.`);
    return answer;
}

const changing = new Set<string>();

/** Enrol over direct SSH, including when replacing an expired grant. Off
 * takes effect locally even if the server can't return a receipt. */
export async function setSshRelay(name: string, on: boolean): Promise<{ entry: ServerEntry; unconfirmed?: boolean }> {
    if (changing.has(name)) throw new ServerError(`The relay setting for ${name} is already changing.`);
    changing.add(name);
    try {
        const e = requireServer(name);
        const machine = thisDesktop().id;
        const current = () => {
            const saved = getServer(name);
            if (!saved || saved.destination !== e.destination || saved.port !== e.port || saved.addedAt !== e.addedAt || saved.sshRelay !== e.sshRelay) {
                throw new ServerError("The server changed. Try again.");
            }
            return saved;
        };
        if (!on) {
            if (!e.sshRelay) return { entry: e };
            const saved = saveServer({ ...current(), sshRelay: undefined });
            try {
                const reply = await request(e, ["revoke", machine]).catch(() => undefined);
                return { entry: saved, unconfirmed: reply !== "off" };
            } finally {
                forgetRelay(e);
            }
        }
        // A second --on (or a stale Undo) mustn't replace a working grant.
        if (e.sshRelay) throw new ServerError(`SSH relay already enabled for ${name}. Turn it off first to set it up again.`);
        if (!(await relayTarget(e))) throw new ServerError("Use a direct SSH connection without a proxy, jump host or custom network settings.");
        const token = randomBytes(32).toString("hex"), ref = randomBytes(16).toString("hex");
        chmodSync(ensureDir(serverKeysDir()), 0o700);
        const direct = { ...e, sshRelay: undefined };
        const answer = await request(direct, ["allow", machine, relayDigest(token)]);
        try {
            const route: SshRoute = JSON.parse(answer);
            if (!validRoute(route)) throw new ServerError("This server needs an HTTPS relay.");
            const p = { machine, token, route };
            const { checkSshRelay } = await import("./ssh-proxy");
            await checkSshRelay(p).catch(() => {
                throw new ServerError(`Couldn't reach SSH through the relay for ${name}. Check the relay and whether SSH accepts local connections on the server.`);
            });
            writeFileSync(profile(ref), JSON.stringify(p), { flag: "wx", mode: 0o600 });
            const saved = saveServer({ ...current(), sshRelay: ref });
            forgetRelay(e);
            return { entry: saved };
        } catch (err) {
            const reply = await request(direct, ["revoke", machine, relayDigest(token)]).catch(() => undefined);
            rmSync(profile(ref), { force: true });
            if (reply !== "off") throw new ServerError("Relay setup failed. The server didn't confirm removal.");
            if (err instanceof ServerError) throw err;
            throw new ServerError("Couldn't save the SSH relay. Try again over direct SSH.");
        }
    } finally {
        changing.delete(name);
    }
}
