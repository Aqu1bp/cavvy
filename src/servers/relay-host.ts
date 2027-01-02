// The server's SSH relay is independent of "host run". It must be able
// to carry the SSH command that stops, restarts or upgrades that service.
// A file per computer is authoritative even if neither process is up.
import { spawn } from "child_process";
import { randomBytes } from "crypto";
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "fs";
import { join } from "path";
import { letGo } from "../agent/session";
import { cavvyHome, ensureDir } from "../config/paths";
import { writeJson } from "../config/settings";
import { childEnv } from "../util/env";
import { runBounded } from "../util/run-bounded";
import { thisBuild } from "./build";
import { claimService, processStart } from "./service-lock";
import { SshListener, validGrant, type SshGrant, type SshRoute } from "./ssh-transport";
import { onServer } from "./role";

const dir = () => join(cavvyHome(), "server", "ssh-relay");
const socket = () => join(dir(), "control");
const grantFile = (machine: string) => join(dir(), machine);
const MACHINE = /^[0-9a-f]{32}$/;
const DAY = 86_400_000;
const LIFETIME = 30 * DAY;

/** Only the port on the server side of a working SSH login. A published
 * port may be forwarded to a different one. Never take it from a caller. */
export function loginPort(connection: string | undefined) {
    const parts = connection?.trim().split(/\s+/);
    const port = parts?.length === 4 && /^\d{1,5}$/.test(parts[3]!) ? Number(parts[3]) : 0;
    if (port < 1 || port > 65535) throw new Error("Turn this on over a direct SSH connection.");
    return port;
}

function grant(machine: string): SshGrant | undefined {
    if (!MACHINE.test(machine)) return;
    try {
        const file = grantFile(machine);
        if (statSync(file).mtimeMs + LIFETIME <= Date.now()) return;
        const g: SshGrant = JSON.parse(readFileSync(file, "utf8"));
        if (g.machine === machine && validGrant(g)) return g;
    } catch { /* A missing or unreadable grant never opens a port. */ }
}

function active() {
    return existsSync(dir()) && readdirSync(dir()).some((name) => grant(name));
}

/** Renew an existing grant only as a result of a successful SSH login,
 * never because somebody presented a transport token. */
export function renewRelay(machine: string, digest: string) {
    if (grant(machine)?.digest !== digest) return;
    const now = new Date();
    try { utimesSync(grantFile(machine), now, now); } catch { /* removed concurrently */ }
}

/** A stale socket after a crash is not a running listener. Don't rely on
 * a particular platform's spelling of a refused Unix socket error. */
async function control(path: string, ms = 2000): Promise<Response | undefined> {
    if (!existsSync(socket())) return;
    const signal = ms ? AbortSignal.timeout(ms) : undefined;
    try {
        return await fetch("http://cavvy/" + path, { unix: socket(), signal, timeout: false });
    } catch {
        if (signal?.aborted) throw new Error("The SSH relay didn't respond.");
    }
}

async function address(): Promise<SshRoute | undefined> {
    const r = await control("address", 6500);
    if (!r) return;
    if (!r.ok) throw new Error("The server couldn't reach a relay.");
    return await r.json() as SshRoute;
}

/** Revoke on disk first. The private socket also asks a running listener
 * to retire any connections already using that grant. */
export async function revokeRelay(machine: string, digest?: string) {
    if (!MACHINE.test(machine)) throw new Error("Invalid machine.");
    if (digest && grant(machine)?.digest !== digest) return;
    rmSync(grantFile(machine), { force: true });
    await control("recheck");
}

async function launch() {
    const bin = join(cavvyHome(), "server", "current", "cavvy");
    const argv = [bin, "host", "relay", "listen"];
    // A systemd restart also kills detached children in the service's
    // cgroup. A separate user unit survives a restart of cavvy.service.
    const systemd = process.platform === "linux" && (Bun.isStandaloneExecutable || !process.env.CAVVY_SERVER_PROGRAM) && Bun.which("systemd-run");
    const env = childEnv({ CAVVY_NO_KEYCHAIN: "1" });
    const detached = () => {
        const child = spawn(bin, argv.slice(1), { detached: true, stdio: "ignore", env });
        child.on("error", () => undefined);
        child.unref();
    };
    if (!systemd) return detached();
    // An SSH login need not itself run in a unit. Ask the user manager
    // first, with the same detached fallback as the Cavvy service.
    const opts = ["--user", "--collect", "--unit=cavvy-ssh-relay", "--property=Restart=on-failure", "--setenv=CAVVY_NO_KEYCHAIN=1"];
    if (env.CAVVY_RELAYS) opts.push("--setenv=CAVVY_RELAYS");
    if (!await requestRelayUnit([systemd, ...opts, ...argv], env)) detached();
}

/** A failed start can mean systemd is already restarting the named unit.
 * Racing it with a detached child would put the relay in cavvy.service,
 * where the next service restart cuts its SSH connection. Only fall back
 * when the user manager itself is unavailable. */
export async function requestRelayUnit(command: string[], env: Record<string, string>): Promise<boolean> {
    const runs = (argv: string[]) => runBounded(argv, { cwd: cavvyHome(), env, timeoutMs: 1500 })
        .then((r) => r.code === 0, () => false);
    return await runs(command) || await runs(["systemctl", "--user", "show", "--property=Version"]);
}

/** Only on an opted-in host. A service restart can install a new build
 * while the SSH connection that asked for it still uses the old one. */
let supervising = false;
export function watchRelay(log: (message: string) => void) {
    if (supervising) return;
    supervising = true;
    let delay = 250;
    const check = async () => {
        try {
            if (!active()) {
                supervising = false;
                return;
            }
            // Keep one private socket open. Losing the listener wakes the
            // host immediately, with no polling while both are healthy.
            const r = await control("service?build=" + encodeURIComponent(thisBuild()), 0);
            if (!r && active()) {
                await launch();
                delay = Math.min(delay * 2, 10_000);
            } else delay = r?.status === 202 ? 250 : 1000;
        } catch {
            delay = 10_000;
            log("Couldn't check the SSH relay.");
        }
        setTimeout(check, delay).unref();
    };
    void check();
}

async function allow(g: SshGrant) {
    if (!validGrant(g)) throw new Error("Invalid SSH relay request.");
    chmodSync(ensureDir(dir()), 0o700);
    // Keep an older, working grant until a replacement address is known.
    let there = await address();
    if (!there) {
        for (let i = 0; i < 80 && !there; i++) {
            if (i % 20 === 0) await launch();
            await Bun.sleep(50);
            there = await address();
        }
    }
    if (!there) throw new Error("The server couldn't start its SSH relay.");
    writeJson(grantFile(g.machine), g, 0o600);
    await control("recheck");
    const host = process.env.CAVVY_HOST_SOCKET || join(cavvyHome(), "server", "control.sock");
    if (existsSync(host)) await fetch("http://cavvy/relay", { unix: host, method: "POST", signal: AbortSignal.timeout(1000) }).catch(() => undefined);
    return there;
}

function listenerKey() {
    const path = join(dir(), "key");
    if (!existsSync(path)) writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
    const key = readFileSync(path, "utf8");
    if (!/^[0-9a-f]{64}$/.test(key)) throw new Error("Can't read the relay key.");
    return Buffer.from(key, "hex");
}

async function listen() {
    const lock = join(dir(), "listener");
    const state = join(dir(), "state.json");
    chmodSync(ensureDir(dir()), 0o700);
    if (claimService(lock, state) !== undefined) return;
    try {
        // The previous owner may have died without unlinking the socket.
        // It must never appear to belong to this process.
        rmSync(socket(), { force: true });
        const build = thisBuild();
        writeJson(state, { build, pid: process.pid, start: processStart(process.pid) }, 0o600);
        // Tests run this checkout against loopback stand-ins. An installed
        // server always uses the normal iroh configuration.
        const local = !Bun.isStandaloneExecutable && process.env.CAVVY_TEST_SSH_RELAY === "local";
        const server = await SshListener.start(listenerKey(), grant, local);
        const done = Promise.withResolvers<void>();
        let timer: ReturnType<typeof setTimeout>;
        const check = () => {
            clearTimeout(timer);
            server.recheck();
            if (active()) timer = setTimeout(check, 60_000);
            else timer = setTimeout(() => active() ? check() : done.resolve(), 2000);
        };
        // Bun 1.4.4 accepts idleTimeout on Unix sockets but only types it on TCP.
        // Its per-request override still disconnects a quiet supervisor.
        const options = { unix: socket(), idleTimeout: 0 };
        const control = Bun.serve({
            ...options as Bun.Serve.UnixServeOptions<undefined>,
            async fetch(req) {
                const url = new URL(req.url);
                const path = url.pathname;
                if (path === "/service") {
                    if (url.searchParams.get("build") === build) {
                        if (!req.signal.aborted) await new Promise<void>((end) => req.signal.addEventListener("abort", () => end(), { once: true }));
                    } else if (!server.busy) {
                        // The new host restarts us once this socket closes.
                        setTimeout(() => { if (!server.busy) done.resolve(); }, 10);
                        return new Response(null, { status: 202 });
                    }
                    return new Response(null, { status: 204 });
                }
                if (path === "/recheck") {
                    check();
                    return new Response(null, { status: 204 });
                }
                if (path !== "/address") return new Response(null, { status: 404 });
                // Time to obtain an address and install the initial grant.
                clearTimeout(timer);
                timer = setTimeout(check, 15_000);
                try {
                    return Response.json(await server.address());
                } catch {
                    return new Response(null, { status: 503 });
                }
            },
        });
        chmodSync(socket(), 0o600);
        timer = setTimeout(check, 15_000);
        process.once("SIGTERM", done.resolve);
        process.once("SIGINT", done.resolve);
        await done.promise;
        clearTimeout(timer);
        control.stop(true);
        rmSync(socket(), { force: true });
        await server.stop();
    } finally {
        rmSync(state, { force: true });
        letGo(lock);
    }
}

export async function hostRelay([verb, machine, digest]: string[]): Promise<number> {
    if (!onServer()) throw new Error("Only an installed Cavvy server can relay SSH.");
    if (verb === "listen") await listen();
    else if (verb === "allow" && machine && digest) {
        const route = await allow({ machine, digest, port: loginPort(process.env.SSH_CONNECTION) });
        process.stdout.write(`relay=${JSON.stringify(route)}\n`);
    } else if (verb === "revoke" && machine) {
        await revokeRelay(machine, digest);
        process.stdout.write("relay=off\n");
    } else throw new Error("Unknown SSH relay request.");
    return 0;
}
