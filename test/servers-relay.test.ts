// No SSH account, network relay, or service manager. The real iroh bindings
// carry test bytes to a stand-in SSH listener on loopback.
import { afterAll, afterEach, expect, test } from "bun:test";
import { randomBytes } from "crypto";
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "fs";
import { createServer, type Socket } from "net";
import { join } from "path";
import type { BuildSource } from "../src/servers/build";
import { fakeSsh } from "./helpers/fake-ssh";
import { isolate, tempDir } from "./helpers/isolate";

const iso = isolate();
const { SshListener, relayDigest, relayStream, RelayDenied } = await import("../src/servers/ssh-transport");
const machine = "a".repeat(32);
const banner = Buffer.from("SSH-2.0-Test\r\n");
const cleanup: (() => unknown)[] = [];

afterAll(() => iso.cleanup());
afterEach(async () => {
    for (const f of cleanup.splice(0).reverse()) await f();
});

async function listening(accept: (s: Socket) => void) {
    const sockets = new Set<Socket>();
    const server = createServer((s) => {
        sockets.add(s);
        s.on("error", () => s.destroy()).on("close", () => sockets.delete(s));
        accept(s);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanup.push(() => {
        for (const s of sockets) s.destroy();
        server.close();
    });
    const addr = server.address();
    if (typeof addr !== "object" || !addr) throw new Error("missing address");
    return addr.port;
}

async function fixture() {
    let calls = 0;
    const port = await listening((s) => {
        calls++;
        s.write(banner);
        s.pipe(s);
    });
    const token = randomBytes(32).toString("hex");
    const grant = { machine, port, digest: relayDigest(token) };
    let allowed = true;
    const host = await SshListener.start(randomBytes(32), (who) => allowed && who === machine ? grant : undefined, true);
    cleanup.push(() => host.stop());
    const route = await host.address();
    const dial = (key = token, who = machine) => {
        const control = new AbortController();
        cleanup.push(() => control.abort());
        return relayStream(route, who, key, control.signal);
    };
    return { port, route, token, dial, calls: () => calls, busy: () => host.busy, revoke() { allowed = false; host.recheck(); } };
}

test("when OpenSSH hangs up its proxy the listener is free to update", async () => {
    const f = await fixture();
    const home = tempDir();
    mkdirSync(join(home, "server-keys"));
    const ref = randomBytes(16).toString("hex");
    writeFileSync(join(home, "server-keys", `${ref}.relay`), JSON.stringify({ machine, route: f.route, token: f.token }), { mode: 0o600 });
    const target = Buffer.from(JSON.stringify({ host: "127.0.0.1", port: await listening(() => {}) })).toString("base64url");
    const proxy = Bun.spawn([process.execPath, "--no-env-file", join(import.meta.dir, "../src/index.ts"), "__ssh-proxy", ref, target], {
        stdin: "pipe", stdout: "pipe", stderr: "pipe",
        env: { ...process.env, CAVVY_HOME: home, CAVVY_TEST_SSH_RELAY: "local" },
    });
    cleanup.push(async () => {
        if (proxy.exitCode === null && proxy.signalCode === null) proxy.kill();
        await proxy.exited;
    });
    const first = await proxy.stdout.getReader().read();
    expect(first.value?.length).toBeGreaterThan(0);
    expect(f.busy()).toBe(true);
    proxy.kill("SIGHUP");
    await proxy.exited;
    const until = Date.now() + 2000;
    while (f.busy() && Date.now() < until) await Bun.sleep(20);
    expect(f.busy()).toBe(false);
}, 12_000);

test("two SSH processes carry the greeting and arbitrary binary data independently", async () => {
    const f = await fixture();
    await Promise.all([1024, 1_400_000].map(async (n) => {
        const { stream, rest } = await f.dial();
        const data = randomBytes(n);
        const writing = stream.send.writeAll(data);
        const chunks = [rest];
        for (let got = rest.length; got < n + banner.length;) {
            const chunk = await stream.recv.read(65536);
            if (!chunk.length) throw new Error("early end");
            chunks.push(chunk);
            got += chunk.length;
        }
        await writing;
        expect(Buffer.concat(chunks).equals(Buffer.concat([banner, data]))).toBe(true);
    }));
    expect(f.calls()).toBe(2);
}, 15_000);

test("a missing, wrong or revoked grant never reaches SSH and revocation ends an open stream", async () => {
    const f = await fixture();
    await expect(f.dial("0".repeat(64))).rejects.toBeInstanceOf(RelayDenied);
    await expect(f.dial(undefined, "b".repeat(32))).rejects.toBeInstanceOf(RelayDenied);
    expect(f.calls()).toBe(0);
    const { stream } = await f.dial();
    f.revoke();
    await expect(f.dial()).rejects.toBeInstanceOf(RelayDenied);
    expect(f.calls()).toBe(1);
    while ((await stream.recv.read(1024).catch(() => new Uint8Array())).length) { /* read through the greeting */ }
}, 12_000);

const { setUpServer } = await import("../src/servers/install");
const { ServerLink } = await import("../src/servers/connect");
const { ServerLinks } = await import("../src/servers/manager");
const { stopRemote, pairOverSsh, revokeOverSsh } = await import("../src/servers/service");
const { saveServer, requireServer, thisDesktop } = await import("../src/servers/store");
const { setSshRelay, readRelay } = await import("../src/servers/relay-profile");
const { loginPort } = await import("../src/servers/relay-host");
const { sshCommandArgv, sshTunnelArgv, sshSocksArgv } = await import("../src/servers/ssh");
const { chooseSshRoute } = await import("../src/servers/ssh-proxy");

test("only the port reported by the SSH server is eligible", () => {
    expect(loginPort("192.0.2.10 49152 192.0.2.1 2022")).toBe(2022);
    for (const connection of [undefined, "", "host 1234 here 0", "a b c 70000", "a b c -1", "a b c 22 extra", "a b c 22.0"]) {
        expect(() => loginPort(connection)).toThrow();
    }
});

async function installed(o: { greeting?: Buffer } = {}) {
    const old = { SSH_CONNECTION: process.env.SSH_CONNECTION, CAVVY_TEST_SSH_RELAY: process.env.CAVVY_TEST_SSH_RELAY };
    const fake = fakeSsh();
    fake.trust("box.example");
    const id = "aaaaaaaaaaaa-1";
    const entry = saveServer({ name: "box", destination: "dev@box.example", addedAt: new Date().toISOString() });
    const source = { id, gui: false, build: async () => fake.bundle(id), compare: (theirs: string) => theirs === id ? "same" : "older" } as BuildSource;
    const folder = join(fake.home, ".cavvy", "server", "ssh-relay");
    const file = join(folder, thisDesktop().id);
    let reached = 0;
    const port = await listening((s) => {
        reached++;
        s.write(o.greeting ?? banner);
        s.pipe(s);
    });
    process.env.SSH_CONNECTION = `192.0.2.10 55555 192.0.2.1 ${port}`;
    process.env.CAVVY_TEST_SSH_RELAY = "local";
    cleanup.push(async () => {
        fake.fail();
        fake.restoreHostKey();
        await revokeOverSsh(entry, thisDesktop().id).catch(() => undefined);
        await stopRemote(entry).catch(() => undefined);
        const until = Date.now() + 5000;
        while (existsSync(join(folder, "control")) && Date.now() < until) await Bun.sleep(30);
        const stopped = !existsSync(join(folder, "control"));
        fake.cleanup();
        for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
        expect(stopped).toBe(true);
    });
    await setUpServer(entry, { source });
    return { fake, entry, source, folder, file, port, reached: () => reached };
}

test("opt in over SSH, retain strict verification and revoke even when the Cavvy service is stopped", async () => {
    const { fake, entry, folder, file, port, reached } = await installed();
    expect(sshCommandArgv(entry, "true").join(" ")).not.toContain("ProxyCommand=");
    expect(existsSync(folder)).toBe(false);
    for (const cfg of ["proxyjump bastion", "proxycommand custom", "bindinterface en0", "checkhostip yes"]) {
        fake.settings([cfg]);
        await expect(setSshRelay("box", true)).rejects.toThrow(/direct SSH/);
        expect(requireServer("box").sshRelay).toBeUndefined();
    }
    fake.settings();
    const { entry: enabled } = await setSshRelay(entry.name, true);
    expect(reached()).toBe(1); // Enrolment reached sshd without the direct route.
    const ref = enabled.sshRelay!;
    const p = readRelay(ref)!;
    expect(p?.route.local).toMatch(/^127\.0\.0\.1:/);
    const saved = join(iso.home, "server-keys", `${ref}.relay`);
    expect(statSync(saved).mode & 0o777).toBe(0o600);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, "utf8")).port).toBe(port);
    for (const text of [readFileSync(file, "utf8"), readFileSync(join(iso.home, "servers.json"), "utf8"), JSON.stringify(fake.calls())]) {
        expect(text.includes(p.token)).toBe(false);
    }
    for (const args of [sshCommandArgv(enabled, "true"), sshTunnelArgv(enabled, 4000, 5000), sshSocksArgv(enabled, 6000)]) {
        expect(args).toContain("StrictHostKeyChecking=yes");
        expect(args).toContain(entry.destination);
        expect(args.join(" ")).toContain("ProxyCommand=");
        expect(args.join(" ").includes(p.token)).toBe(false);
    }
    const direct = await chooseSshRoute(ref, { host: "127.0.0.1", port });
    expect(direct.viaRelay).toBe(false);
    direct.stop();
    expect(reached()).toBe(2);
    const target = { host: "127.0.0.1", port: await listening(() => {}) };
    const over = await chooseSshRoute(ref, target);
    expect(over.viaRelay).toBe(true);
    expect(over.bytes.equals(banner)).toBe(true);
    over.stop();
    expect(reached()).toBe(3);
    fake.settings(["proxyjump bastion"]);
    expect(sshCommandArgv(enabled, "true").join(" ")).not.toContain("ProxyCommand=");
    fake.settings();
    fake.fail("auth");
    await expect(pairOverSsh(enabled, thisDesktop())).rejects.toMatchObject({ kind: "auth", permanent: true });
    fake.fail();
    fake.changeHostKey();
    await expect(pairOverSsh(enabled, thisDesktop())).rejects.toMatchObject({ kind: "host-changed", permanent: true });
    fake.restoreHostKey();
    await revokeOverSsh(enabled, thisDesktop().id, { client: "f".repeat(16) });
    expect(existsSync(file)).toBe(true);
    await stopRemote(enabled);
    const still = await chooseSshRoute(ref, target);
    expect(still.viaRelay).toBe(true);
    still.stop();
    await setSshRelay(entry.name, false);
    expect(requireServer(entry.name).sshRelay).toBeUndefined();
    expect(existsSync(saved)).toBe(false);
    expect(existsSync(file)).toBe(false);
    await expect(relayStream(p.route, p.machine, p.token, AbortSignal.timeout(4000))).rejects.toBeInstanceOf(RelayDenied);
}, 40_000);

test("a missing relay credential does not shorten the direct SSH timeout", async () => {
    const port = await listening((s) => setTimeout(() => s.write(banner), 1850));
    const r = await chooseSshRoute("f".repeat(32), { host: "127.0.0.1", port });
    r.stop();
    expect(r.viaRelay).toBe(false);
});

test("a reachable relay without an SSH greeting rolls back the grant", async () => {
    const { file, entry, reached } = await installed({ greeting: Buffer.alloc(8192, 65) });
    await expect(setSshRelay(entry.name, true)).rejects.toThrow(/reach SSH through the relay/);
    expect(reached()).toBe(1);
    expect(requireServer(entry.name).sshRelay).toBeUndefined();
    expect(existsSync(file)).toBe(false);
}, 25_000);

test("off during an outage forgets the token and no later direct login renews the orphaned grant", async () => {
    const { fake, file, entry } = await installed();
    const { entry: enabled } = await setSshRelay(entry.name, true);
    const then = new Date(Date.now() - 24 * 3600_000);
    utimesSync(file, then, then);
    await pairOverSsh(enabled, thisDesktop());
    expect(statSync(file).mtimeMs).toBeGreaterThan(then.getTime() + 60_000);
    fake.fail("refused");
    const off = await setSshRelay(entry.name, false);
    expect(off.unconfirmed).toBe(true);
    expect(readRelay(enabled.sshRelay!)).toBeUndefined();
    expect(requireServer(entry.name).sshRelay).toBeUndefined();
    fake.fail();
    utimesSync(file, then, then);
    const before = statSync(file).mtimeMs;
    await pairOverSsh(requireServer(entry.name), thisDesktop());
    expect(statSync(file).mtimeMs).toBe(before);
}, 25_000);

test("an open link uses a CLI change on its next login, including off and immediate Undo", async () => {
    const { fake, entry, file } = await installed();
    const link = new ServerLink(entry, { desktop: true });
    cleanup.push(() => link.stop());
    await link.start();
    for (const on of [true, false, true]) {
        await setSshRelay(entry.name, on);
        await link.pair();
        const last = fake.calls().at(-1)!;
        expect(!!last.opts.ProxyCommand).toBe(on);
        expect(existsSync(file)).toBe(on);
    }
}, 35_000);

test("a returning tunnel renews the enabled relay through the same SSH login", async () => {
    const { fake, entry, file } = await installed();
    const link = new ServerLink(entry, { desktop: true, backoffMs: [10] });
    cleanup.push(() => link.stop());
    await link.start();
    await setSshRelay(entry.name, true);
    for (let drop = 0; drop < 2; drop++) {
        const was = link.state;
        const before = fake.calls().length;
        const then = new Date(Date.now() - 24 * 3600_000);
        utimesSync(file, then, then);
        expect(fake.dropTunnel()).toBe(true);
        await until(() => link.state !== was && link.state.state === "connected");
        const calls = fake.calls().slice(before);
        const tunnel = calls.find((c) => c.forward);
        expect(tunnel?.opts.ProxyCommand).toBeTruthy();
        expect(tunnel?.pairForward).toBeTruthy();
        if (drop) expect(calls.some((c) => c.command)).toBe(false);
        expect(statSync(file).mtimeMs).toBeGreaterThan(then.getTime() + 60_000);
    }
}, 25_000);

test("forget is immediate, Undo never re-enables a relay and the window hears if revocation failed", async () => {
    const { fake, entry } = await installed();
    const { entry: enabled } = await setSshRelay(entry.name, true);
    const warnings: string[] = [];
    const links = new ServerLinks({ onRelayUnconfirmed: (name) => warnings.push(name) });
    cleanup.push(() => links.stopAll());
    const held = fake.hold();
    try {
        await links.remove(entry.name);
        expect(() => requireServer(entry.name)).toThrow();
        links.restore(entry.name);
        expect(requireServer(entry.name).sshRelay).toBeUndefined();
        expect(warnings).toEqual([]);
    } finally {
        held.release();
    }
    await until(() => !readRelay(enabled.sshRelay!));
    expect(warnings).toEqual([]);
    await setSshRelay(entry.name, true);
    fake.fail("refused");
    await links.remove(entry.name);
    await until(() => warnings.length > 0);
    expect(warnings).toEqual([entry.name]);
}, 35_000);

async function until(yes: () => boolean, ms = 6000) {
    const end = Date.now() + ms;
    while (!yes()) {
        if (Date.now() > end) throw new Error("Expected the listener to change state.");
        await Bun.sleep(25);
    }
}

function listenerState(folder: string): { pid: number; build: string } | undefined {
    try {
        return JSON.parse(readFileSync(join(folder, "state.json"), "utf8"));
    } catch {
        return undefined;
    }
}

test("a racing unit restart never puts the relay inside the service it carries", async () => {
    const { requestRelayUnit } = await import("../src/servers/relay-host");
    const bin = tempDir();
    const checked = join(bin, "manager-checked");
    writeFileSync(join(bin, "systemctl"), '#!/bin/sh\n[ "$*" = "--user show --property=Version" ] || exit 2\necho checked > "$CHECKED"\nexit "$MANAGER_STATUS"\n', { mode: 0o700 });
    const env = { PATH: bin, CHECKED: checked, MANAGER_STATUS: "0" };
    expect(await requestRelayUnit(["/bin/sh", "-c", "exit 0"], env)).toBe(true);
    expect(existsSync(checked)).toBe(false);
    const alreadyRunning = ["/bin/sh", "-c", "exit 1"];
    expect(await requestRelayUnit(alreadyRunning, env)).toBe(true);
    expect(existsSync(checked)).toBe(true);
    // A host without a user manager still needs the detached fallback.
    expect(await requestRelayUnit(alreadyRunning, { ...env, MANAGER_STATUS: "1" })).toBe(false);
});

test("a quiet listener keeps its supervisor connected until the host leaves", async () => {
    const { folder, entry } = await installed();
    await setSshRelay(entry.name, true);
    const { build } = listenerState(folder)!;
    // Outlast Bun's default ten-second idle cutoff, including the timer's rounding.
    const signal = AbortSignal.timeout(16_000);
    const watching = fetch("http://cavvy/service?build=" + encodeURIComponent(build), {
        unix: join(folder, "control"), timeout: false, signal,
    });
    await expect(watching).rejects.toHaveProperty("name", "TimeoutError");
    expect(signal.aborted).toBe(true);
}, 35_000);

test("the host recovers its listener after a crash, stale socket and reused pid without changing its identity", async () => {
    const { folder, entry } = await installed();
    const { entry: enabled } = await setSshRelay(entry.name, true);
    const p = readRelay(enabled.sshRelay!)!;
    const { pid } = listenerState(folder)!;
    const lock = join(folder, "listener.lock");
    expect(pid).toBeGreaterThan(1);
    expect(pid).not.toBe(process.pid);
    expect(JSON.parse(readFileSync(lock, "utf8")).pid).toBe(pid);
    process.kill(pid, "SIGKILL"); // Only the listener started in this fixture's private home.
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 60_000 }));
    await until(() => {
        const next = listenerState(folder);
        return !!next && next.pid !== pid && existsSync(join(folder, "control"));
    }, 18_000);
    const r = await fetch("http://cavvy/address", { unix: join(folder, "control"), signal: AbortSignal.timeout(3000) });
    const address = await r.json() as typeof p.route;
    expect(address.id).toBe(p.route.id);
    // An isolated endpoint gets a new ephemeral UDP port each time.
    const pipe = await relayStream(address, p.machine, p.token, AbortSignal.timeout(4000));
    pipe.stop();
}, 35_000);

test("an updated server keeps active SSH traffic and replaces the idle relay with its new build", async () => {
    const { fake, folder, entry } = await installed();
    const { entry: enabled } = await setSshRelay(entry.name, true);
    const p = readRelay(enabled.sshRelay!)!;
    const using = new AbortController();
    cleanup.push(() => using.abort());
    const live = await relayStream(p.route, p.machine, p.token, using.signal);
    const before = listenerState(folder)!;
    const id = "bbbbbbbbbbbb-2";
    const source = { id, gui: false, build: async () => fake.bundle(id), compare: (theirs: string) => theirs === id ? "same" : "older" } as BuildSource;
    await setUpServer(enabled, { source, confirmRestart: async () => true });
    expect(listenerState(folder)).toEqual(expect.objectContaining(before));
    const sample = randomBytes(1000);
    await live.stream.send.writeAll(sample);
    let answer = Buffer.from(live.rest);
    while (answer.length < sample.length + banner.length) {
        const b = await live.stream.recv.read(2048);
        if (!b.length) throw new Error("SSH was cut during update");
        answer = Buffer.concat([answer, b]);
    }
    expect(answer.equals(Buffer.concat([banner, sample]))).toBe(true);
    live.stop();
    await until(() => listenerState(folder)?.build === id, 17_000);
    expect(listenerState(folder)?.pid).not.toBe(before.pid);
}, 45_000);

test("an expired relay cannot reach SSH or renew itself, even with its old credential", async () => {
    const { file, entry, reached } = await installed();
    const { entry: enabled } = await setSshRelay(entry.name, true);
    const p = readRelay(enabled.sshRelay!)!;
    const then = new Date(Date.now() - 31 * 24 * 3600_000);
    utimesSync(file, then, then);
    const before = statSync(file).mtimeMs;
    await pairOverSsh(enabled, thisDesktop());
    expect(statSync(file).mtimeMs).toBe(before);
    await expect(relayStream(p.route, p.machine, p.token, AbortSignal.timeout(3000))).rejects.toBeInstanceOf(RelayDenied);
    expect(reached()).toBe(1);
}, 20_000);
