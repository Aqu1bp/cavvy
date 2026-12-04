// How a phone away from this computer's network still reaches it (docs/mobile.md): through one of the user's
// servers, which the phone reaches by itself over SSH. While phones are paired, this computer keeps a reverse
// tunnel to each server that has a phone's key: a port on that server's own loopback that reaches the port phones
// connect to here. The port goes into the server's Cavvy folder, one file per phone (PHONE_DOOR), and the phone's
// key may read its own (`door` in phone.sh) and forward to it. The phone then speaks TLS to this computer inside
// that forward, taking only this computer's certificate, as it does on the same network.

import { mkdirSync, readFileSync, writeFileSync } from "fs";
import { dirname } from "path";
import { childEnv } from "../util/env";
import { PHONE_DOOR } from "./service";
import { allocatedPort, remoteSh, ssh, sshReverseArgv } from "./ssh";
import type { ServerEntry } from "./store";

/** Waits before trying a tunnel again, after each failure in a row. */
const BACKOFF_MS = [5_000, 15_000, 60_000, 300_000];

export interface RelayWanted {
    server: ServerEntry;
    /** The phones whose key is on it. */
    phones: string[];
}

/** A tunnel's ssh, as recorded: its pid, and what it was started with, to know it's still that one. */
interface Recorded {
    pid: number;
    argv: string[];
}

/** What a process runs, as ps shows it; undefined once it's gone. */
async function commandOf(pid: number): Promise<string | undefined> {
    try {
        const ps = Bun.spawn(["ps", "-o", "command=", "-p", String(pid)], { stdin: "ignore", stdout: "pipe", stderr: "ignore", env: childEnv() });
        const out = (await new Response(ps.stdout).text()).trim();
        return (await ps.exited) === 0 && out ? out : undefined;
    } catch {
        return undefined;
    }
}

/**
 * Ends the tunnels a run of this computer's Cavvy left when it ended without closing them (killed, or crashed):
 * each one recorded, if that pid still runs what was recorded. Otherwise each would hold its port on the server
 * for good, and a phone could go on reaching this computer through it.
 */
export async function endLeftTunnels(recorded: Recorded[], log: (m: string) => void) {
    for (const r of recorded) {
        if (!Number.isInteger(r.pid) || r.pid <= 1 || !Array.isArray(r.argv) || !r.argv.length) continue;
        if ((await commandOf(r.pid)) !== r.argv.join(" ")) continue;
        try {
            process.kill(r.pid, "SIGTERM");
            log(`phones: ended a tunnel an earlier run left (pid ${r.pid})`);
        } catch {
            // it ended meanwhile
        }
    }
}

class Tunnel {
    private proc?: Bun.Subprocess<"ignore", "ignore", "pipe">;
    /** What it was started with. */
    argv: string[] = [];
    private port?: number;
    private told = "";
    private failures = 0;
    private timer?: ReturnType<typeof setTimeout>;
    private stopped = false;

    constructor(
        private e: ServerEntry,
        private local: number,
        private phones: string[],
        private log: (m: string) => void,
        private changed: () => void,
    ) {}

    get pid(): number | undefined {
        return this.proc?.pid;
    }

    get key() {
        return `${this.e.name}\0${this.e.destination}\0${this.e.port ?? ""}\0${this.local}`;
    }

    start() {
        if (this.stopped || this.proc) return;
        let proc: Bun.Subprocess<"ignore", "ignore", "pipe">;
        this.argv = sshReverseArgv(this.e, this.local);
        try {
            proc = Bun.spawn(this.argv, { stdin: "ignore", stdout: "ignore", stderr: "pipe", env: childEnv() });
        } catch (err) {
            this.log(`phones: ${this.e.name}: no tunnel: ${(err as Error).message}`);
            return this.again();
        }
        this.proc = proc;
        this.changed();
        void this.read(proc);
        void proc.exited.then(() => {
            if (this.proc !== proc) return;
            this.proc = undefined;
            this.port = undefined;
            this.told = "";
            this.changed();
            if (!this.stopped) this.again();
        });
    }

    private async read(proc: Bun.Subprocess<"ignore", "ignore", "pipe">) {
        const d = new TextDecoder();
        let said = "";
        try {
            for await (const chunk of proc.stderr) {
                said = (said + d.decode(chunk, { stream: true })).slice(-4000);
                if (this.port !== undefined) continue;
                const port = allocatedPort(said);
                if (port === undefined) continue;
                this.port = port;
                this.failures = 0;
                void this.publish();
            }
        } catch {
            // the process ended
        }
    }

    /** The phones on this server are told where the tunnel is (or, with `-`, that there's none). */
    private async publish() {
        const port = this.port;
        if (port === undefined || !this.phones.length) return;
        const what = `${port}\0${this.phones.join(",")}`;
        if (what === this.told) return;
        this.told = what;
        try {
            const r = await ssh(this.e, remoteSh(PHONE_DOOR, [String(port), ...this.phones]), { timeoutMs: 30_000 });
            if (r.code !== 0 || !/^door=ok$/m.test(r.stdout)) throw new Error(`exit ${r.code}`);
        } catch (err) {
            if (this.told === what) this.told = "";
            this.log(`phones: ${this.e.name}: couldn't say where the tunnel is: ${(err as Error).message}`);
        }
    }

    setPhones(phones: string[]) {
        this.phones = phones;
        void this.publish();
    }

    private again() {
        if (this.stopped) return;
        clearTimeout(this.timer);
        const wait = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
        this.failures++;
        this.timer = setTimeout(() => this.start(), wait);
        this.timer.unref?.();
    }

    /** Closes it. `withdraw`: the phones' files on the server are taken away too (they'd name a port nobody holds). */
    stop(withdraw: boolean) {
        this.stopped = true;
        clearTimeout(this.timer);
        this.proc?.kill();
        this.proc = undefined;
        this.changed();
        if (withdraw && this.phones.length) void ssh(this.e, remoteSh(PHONE_DOOR, ["-", ...this.phones]), { timeoutMs: 15_000 }).catch(() => undefined);
    }
}

export class PhoneRelay {
    private tunnels = new Map<string, Tunnel>();
    private swept = false;

    /** `pidFile`: where the tunnels running are recorded, for the next run to end any this one leaves. */
    constructor(
        private log: (m: string) => void,
        private pidFile?: string,
    ) {}

    /** The record, read once, before this run writes its own. */
    private sweep() {
        if (this.swept || !this.pidFile) return;
        this.swept = true;
        let left: Recorded[] = [];
        try {
            const r = JSON.parse(readFileSync(this.pidFile, "utf-8")) as unknown;
            if (Array.isArray(r)) left = r as Recorded[];
        } catch {
            return;
        }
        this.record();
        void endLeftTunnels(left, this.log);
    }

    private record() {
        if (!this.pidFile || !this.swept) return;
        const running: Recorded[] = [];
        for (const t of this.tunnels.values()) if (t.pid !== undefined) running.push({ pid: t.pid, argv: t.argv });
        try {
            mkdirSync(dirname(this.pidFile), { recursive: true, mode: 0o700 });
            writeFileSync(this.pidFile, JSON.stringify(running) + "\n", { mode: 0o600 });
        } catch (err) {
            this.log(`phones: couldn't record the tunnels: ${(err as Error).message}`);
        }
    }

    /** Tunnels to exactly these servers, to `local` (this computer's phone port); none without one. */
    set(local: number | undefined, wanted: RelayWanted[]) {
        this.sweep();
        const keep = new Set<string>();
        if (local !== undefined) {
            for (const w of wanted) {
                if (!w.phones.length) continue;
                keep.add(w.server.name);
                const t = new Tunnel(w.server, local, w.phones, this.log, () => this.record());
                const had = this.tunnels.get(w.server.name);
                if (had && had.key === t.key) {
                    had.setPhones(w.phones);
                    continue;
                }
                had?.stop(false);
                this.tunnels.set(w.server.name, t);
                t.start();
            }
        }
        for (const [name, t] of this.tunnels) {
            if (keep.has(name)) continue;
            t.stop(true);
            this.tunnels.delete(name);
        }
    }

    stop() {
        for (const t of this.tunnels.values()) t.stop(true);
        this.tunnels.clear();
    }
}
