// The program behind test/helpers/fake-ssh.ts: what `ssh` is while a test runs.
//
// It takes ssh's own command line and does, on this machine, what ssh would
// have a server do: a command runs under `sh` with HOME set to the pretend
// server's home; `-N -L` carries a local port to another; and it fails the
// ways ssh fails, in ssh's own words (copied from OpenSSH's output), when the
// test says so or when the pretend server's host key isn't in the pretend
// known_hosts. It reads nothing of the real ~/.ssh and opens no connection.

import { appendFileSync, existsSync, readFileSync, writeFileSync } from "fs";
import { spawn } from "child_process";
import { connect, createServer, type Socket } from "net";
import { join } from "path";

const dir = process.env.FAKE_SSH_DIR!;
const argv = process.argv.slice(2);

const opts = new Map<string, string>();
const flags = new Set<string>();
let port: string | undefined;
let forward: string | undefined;
let pairForward: string | undefined;
let dynamic: string | undefined;
let i = 0;
for (; i < argv.length && argv[i] !== "--"; i++) {
    const a = argv[i]!;
    if (a === "-o") {
        const kv = argv[++i]!;
        const eq = kv.indexOf("=");
        opts.set(kv.slice(0, eq), kv.slice(eq + 1));
    } else if (a === "-p") port = argv[++i];
    else if (a === "-i") opts.set("IdentityFile", argv[++i]!);
    else if (a === "-L") {
        const path = argv[++i]!;
        if (path.startsWith("/")) pairForward = path;
        else forward = path;
    }
    else if (a === "-D") dynamic = argv[++i];
    else flags.add(a);
}
const separated = argv[i] === "--";
const dest = argv[i + 1] ?? "";
const command = argv[i + 2];
const host = dest.slice(dest.lastIndexOf("@") + 1);

interface Behavior {
    refuseSocket?: boolean;
    /** A controlled listener that can delay the tunnel's first health reply. */
    tunnelTo?: number;
    /** Fail every connection this way. */
    fail?: "timeout" | "refused" | "dns" | "auth" | "closed";
    /** The key the server offers (a public key line's type and base64), when it isn't the first one it had. */
    hostKey?: string;
    /** What `ssh -G` says, in place of the usual: lines like "userknownhostsfile /dev/null". */
    settings?: string[];
    /** A command's connection is lost this many milliseconds in. */
    dropSessionAfterMs?: number;
    /**
     * A command's connection is lost this many milliseconds in without the server noticing (a laptop closing, a
     * network going): ssh gives up here, and what was running at the other end runs on.
     */
    vanishSessionAfterMs?: number;
    /** A connection that's slow to be made: having got as far as signing in, it waits until this file is there. */
    holdUntil?: string;
    holdCommandsOnly?: boolean;
    /** A slow network between the two machines (fake-ssh.ts `link`). */
    link?: Link;
}

interface Link {
    /** Round trip, in milliseconds. */
    rttMs: number;
    /** What the link carries each way, in kilobits a second. */
    kbps: number;
    /** Round trips ssh spends before a command runs or a forward is up (TCP, key exchange, signing in). */
    handshakeRtts: number;
    /** Bytes a direction holds before what sends into it waits (the network's and the sockets' buffers). */
    queueBytes: number;
}
const behavior: Behavior = existsSync(join(dir, "behavior.json")) ? JSON.parse(readFileSync(join(dir, "behavior.json"), "utf-8")) : {};
appendFileSync(join(dir, "calls.jsonl"), JSON.stringify({ opts: Object.fromEntries(opts), flags: [...flags], port, forward, pairForward, dynamic, separated, dest, command }) + "\n");

const fail = (text: string): never => {
    process.stderr.write(text + "\n");
    process.exit(255);
};

// As ssh does: the file named on the command line, else the one its settings name, else the usual one.
const said = (key: string) => behavior.settings?.find((l) => l.toLowerCase().startsWith(`${key} `))?.slice(key.length + 1).split(" ")[0];
const knownHosts = opts.get("UserKnownHostsFile") && opts.get("StrictHostKeyChecking") === "yes" ? opts.get("UserKnownHostsFile")! : (said("userknownhostsfile") ?? join(dir, "known_hosts"));
if (flags.has("-G")) {
    const lines = [`hostname ${host}`, ...(port ? [`port ${port}`] : []), ...(behavior.settings ?? [])];
    if (!said("userknownhostsfile")) lines.push(`userknownhostsfile ${knownHosts} ${knownHosts}2`);
    process.stdout.write(lines.join("\n") + "\n");
    process.exit(0);
}

if (behavior.fail === "timeout") fail(`ssh: connect to host ${host} port ${port ?? 22}: Operation timed out`);
if (behavior.fail === "refused") fail(`ssh: connect to host ${host} port ${port ?? 22}: Connection refused`);
if (behavior.fail === "dns") fail(`ssh: Could not resolve hostname ${host}: nodename nor servname provided, or not known`);
if (behavior.fail === "closed") fail(`kex_exchange_identification: Connection closed by remote host\nConnection closed by ${host} port ${port ?? 22}`);

// The host key comes before signing in, as it does with ssh.
const offered = behavior.hostKey ?? readFileSync(join(dir, "hostkey.pub"), "utf-8").trim().split(" ").slice(0, 2).join(" ");
const name = port && port !== "22" ? `[${host}]:${port}` : host;
if (opts.get("StrictHostKeyChecking") === "no" && opts.get("UserKnownHostsFile")) {
    // The look at a key ssh doesn't know: it's written where asked, and nothing signs in.
    writeFileSync(opts.get("UserKnownHostsFile")!, `${name} ${offered}\n`);
    process.stderr.write(`Warning: Permanently added '${name}' (ED25519) to the list of known hosts.\n`);
    fail(`${dest}: Permission denied (publickey).`);
}
const known = knownHosts !== "/dev/null" && existsSync(knownHosts)
    ? readFileSync(knownHosts, "utf-8")
          .split("\n")
          .filter((l) => l.split(" ")[0] === name)
    : [];
if (opts.get("StrictHostKeyChecking") !== "yes") fail("fake ssh: a connection that would accept a host key by itself");
if (!known.length) fail(`No ED25519 host key is known for ${name} and you have requested strict checking.\nHost key verification failed.`);
if (!known.some((l) => l.split(" ").slice(1, 3).join(" ") === offered)) {
    fail(
        [
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
            "@    WARNING: REMOTE HOST IDENTIFICATION HAS CHANGED!     @",
            "@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@@",
            "IT IS POSSIBLE THAT SOMEONE IS DOING SOMETHING NASTY!",
            "Someone could be eavesdropping on you right now (man-in-the-middle attack)!",
            "It is also possible that a host key has just been changed.",
            "The fingerprint for the ED25519 key sent by the remote host is",
            "SHA256:0000000000000000000000000000000000000000000.",
            "Please contact your system administrator.",
            `Add correct host key in ${knownHosts} to get rid of this message.`,
            `Offending ED25519 key in ${knownHosts}:1`,
            `Host key for ${name} has changed and you have requested strict checking.`,
            "Host key verification failed.",
        ].join("\n"),
    );
}
if (opts.get("BatchMode") !== "yes") fail("fake ssh: a connection that could stop to ask for a password");
if (behavior.fail === "auth") fail(`${dest}: Permission denied (publickey).`);

if (behavior.holdUntil && (!behavior.holdCommandsOnly || command !== undefined)) while (!existsSync(behavior.holdUntil)) await Bun.sleep(20);

const link = behavior.link;
// Making the connection: its round trips, and the command line going up.
if (link) await Bun.sleep(link.handshakeRtts * link.rttMs + ((command?.length ?? 0) * 8) / link.kbps);

/**
 * One direction of the slow link, shared by every channel of this connection, as ssh's one TCP connection is: what's
 * sent waits behind what was sent before it, goes at the link's rate, and arrives half a round trip later. Sending
 * stops (the socket's paused) while more than `queueBytes` is in flight.
 */
class Way {
    private busyUntil = 0;
    private inFlight = 0;
    private waiting = new Set<() => void>();
    /** What's on its way, in the order it was sent: it arrives in that order (a timer each could fire out of it). */
    private queue: { at: number; piece: Buffer; deliver: (b: Buffer) => void }[] = [];
    private timer?: ReturnType<typeof setTimeout>;
    /** Every byte this direction has carried. */
    total = 0;
    constructor(private l: Link) {}

    send(data: Buffer, deliver: (b: Buffer) => void, pause: () => void, resume: () => void) {
        const bytesPerMs = (this.l.kbps * 1000) / 8 / 1000;
        this.total += data.length;
        countLater();
        for (let at = 0; at < data.length; at += 16_384) {
            const piece = data.subarray(at, at + 16_384);
            this.busyUntil = Math.max(Date.now(), this.busyUntil) + piece.length / bytesPerMs;
            this.inFlight += piece.length;
            this.queue.push({ at: this.busyUntil + this.l.rttMs / 2, piece, deliver });
        }
        this.pump();
        if (this.inFlight > this.l.queueBytes) {
            pause();
            this.waiting.add(resume);
        }
    }

    private pump() {
        if (this.timer || !this.queue.length) return;
        this.timer = setTimeout(() => {
            this.timer = undefined;
            const now = Date.now();
            while (this.queue.length && this.queue[0]!.at <= now) {
                const { piece, deliver } = this.queue.shift()!;
                this.inFlight -= piece.length;
                deliver(piece);
            }
            if (this.inFlight <= this.l.queueBytes) for (const go of [...this.waiting]) (this.waiting.delete(go), go());
            this.pump();
        }, Math.max(0, this.queue[0]!.at - Date.now()));
    }
}
const up = link && new Way(link);
const down = link && new Way(link);
// What crossed the link, for a benchmark to add up: one file per connection, written a moment after it changes.
let counting: ReturnType<typeof setTimeout> | undefined;
function countLater() {
    counting ??= setTimeout(() => {
        counting = undefined;
        writeFileSync(join(dir, `link-bytes-${process.pid}.json`), JSON.stringify({ up: up?.total ?? 0, down: down?.total ?? 0 }));
    }, 200);
}

if (flags.has("-N") && dynamic) {
    // -D 127.0.0.1:<local>: minimal SOCKS5 no-auth listener for SocksForward tests.
    const parts = dynamic.split(":");
    const bind = parts.length === 2 ? parts[0]! : "127.0.0.1";
    const local = Number(parts.at(-1));
    const server = createServer((socket) => {
        socket.once("data", (buf) => {
            if (buf.length >= 2 && buf[0] === 0x05) socket.write(Buffer.from([0x05, 0x00]));
            else socket.destroy();
        });
        socket.on("error", () => socket.destroy());
    });
    server.on("error", (e) => fail(`bind [${bind}]:${local}: ${(e as NodeJS.ErrnoException).code === "EADDRINUSE" ? "Address already in use" : e.message}\nchannel_setup_fwd_listener_tcpip: cannot listen to port: ${local}\nCould not request local forwarding.`));
    server.listen(local, bind, () => writeFileSync(join(dir, "socks.pid"), String(process.pid)));
    process.on("SIGTERM", () => process.exit(0));
    await new Promise(() => {});
}

if (flags.has("-N")) {
    // -L 127.0.0.1:<local>:127.0.0.1:<remote>
    const parts = (forward ?? "").split(":");
    const local = Number(parts[1]);
    const remote = behavior.tunnelTo ?? Number(parts[3]);
    const silent = join(dir, `silent-${process.pid}`);
    const channels = new Set<ReturnType<typeof connect>>();
    const carry = (from: Socket, path?: string) => {
        if (existsSync(silent)) {
            for (const channel of channels) channel.pause();
            from.on("error", () => from.destroy());
            from.resume();
            return;
        }
        const to = path ? connect(path) : connect(remote, "127.0.0.1");
        channels.add(to);
        const end = () => {
            channels.delete(to);
            from.destroy();
            to.destroy();
        };
        if (up && down) {
            // A channel is opened over the link before anything goes through it: a round trip. What one end sent
            // before it closed still arrives at the other, after the link's delay, and only then is that closed too.
            let toFar = 0;
            let toNear = 0;
            const closed = { from: false, to: false };
            const settle = () => {
                if ((closed.from && toFar === 0) || (closed.to && toNear === 0)) end();
            };
            from.pause();
            setTimeout(() => from.resume(), link!.rttMs);
            from.on("data", (d: Buffer) => {
                toFar++;
                up.send(d, (b) => (to.destroyed || to.write(b), b.byteOffset + b.length >= d.byteOffset + d.length && (toFar--, settle())), () => from.pause(), () => from.resume());
            });
            to.on("data", (d: Buffer) => {
                toNear++;
                down.send(d, (b) => (from.destroyed || from.write(b), b.byteOffset + b.length >= d.byteOffset + d.length && (toNear--, settle())), () => to.pause(), () => to.resume());
            });
            from.on("error", end);
            to.on("error", end);
            from.on("close", () => ((closed.from = true), settle()));
            to.on("close", () => ((closed.to = true), settle()));
        } else {
            from.pipe(to);
            to.pipe(from);
            from.on("error", end);
            to.on("error", end);
            from.on("close", end);
            to.on("close", end);
        }
    };
    const server = createServer((from) => carry(from));
    server.on("error", (e) => fail(`bind [127.0.0.1]:${local}: ${(e as NodeJS.ErrnoException).code === "EADDRINUSE" ? "Address already in use" : e.message}\nchannel_setup_fwd_listener_tcpip: cannot listen to port: ${local}\nCould not request local forwarding.`));
    server.listen(local, "127.0.0.1", () => writeFileSync(join(dir, "tunnel.pid"), String(process.pid)));
    if (pairForward) {
        const [here, there] = pairForward.split(":");
        if (!here || there !== join(dir, "home", ".cavvy", "server", "pair.sock")) fail("Unexpected SSH socket");
        createServer((s) => behavior.refuseSocket ? s.destroy() : carry(s, there)).listen(here!);
    }
    // Some SSH wrappers stay alive after their forward and all its
    // channels have closed. A window can retry inside this gap.
    process.on("SIGUSR2", () => {
        server.close();
        for (const channel of channels) channel.destroy();
        setTimeout(() => process.exit(255), 2500);
    });
    process.on("SIGTERM", () => process.exit(0));
    await new Promise(() => {});
}

if (command === undefined) fail("fake ssh: no command, and no terminal to give a shell");
// The pretend server: its own home and nothing of the test's Cavvy home.
const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !["CAVVY_HOME", "HARNESS_HOME", "FAKE_SSH_DIR", "CAVVY_SSH"].includes(k)) env[k] = v;
env.HOME = join(dir, "home");
env.PATH = `${join(dir, "bin")}:${process.env.PATH ?? ""}`;
env.FAKE_REAL_PATH = process.env.PATH ?? "";
// In a process group of its own, so that a lost connection can take everything it started with it, as a server
// does when a session's connection goes: where `sh` doesn't replace itself with the command (dash), killing `sh`
// alone would leave the command running, still holding this test's pipes open.
// One that will be left running takes nothing of this process's with it: it would hold the test's pipes open.
const child = spawn("sh", ["-c", command!], { stdio: behavior.vanishSessionAfterMs !== undefined ? "ignore" : "inherit", env, cwd: env.HOME, detached: true });
const exited = new Promise<number>((resolve) => child.on("exit", (code, signal) => resolve(code ?? (signal ? 128 : 1))));
if (behavior.dropSessionAfterMs !== undefined) {
    setTimeout(() => {
        try {
            process.kill(-child.pid!, "SIGKILL");
        } catch {
            // already gone
        }
        fail("client_loop: send disconnect: Broken pipe");
    }, behavior.dropSessionAfterMs);
}
if (behavior.vanishSessionAfterMs !== undefined) {
    setTimeout(() => {
        child.unref();
        fail(`Timeout, server ${host} not responding.`);
    }, behavior.vanishSessionAfterMs);
}
process.exit(await exited);
