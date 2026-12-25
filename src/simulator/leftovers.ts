// The simulators agents started and left running. A booted one holds gigabytes (3.8 GB, measured) for as long as it
// runs, and agents seldom shut theirs down, so Cavvy does, once nothing uses it:
//
// - an agent started it, through Cavvy, and it's still that boot (the pid and start of the device's launchd): never
//   one the person, a script or another tool started;
// - for UNUSED_MS nothing in Cavvy has used it or shown it, and no session of its project has worked;
// - Apple's own window for simulators isn't open, nothing builds, tests or debugs with Xcode's tools, and no other
//   program names the device (flutter run -d, a test runner): looked at each minute of the last LOOK_MS.
//
// macOS keeps no record of a device's last use to go by instead: simctl's lastUsedAt and CoreSimulator's log don't
// change for a launch or a screenshot. The list is kept on disk, so what's left when Cavvy restarts isn't forgotten.
// While it's empty, nothing runs.

import { mkdirSync, readFileSync, rmSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { cavvyHome } from "../config/paths";
import { run } from "./simctl";

/** How long a simulator is left unused before it's shut down. */
export const UNUSED_MS = 15 * 60_000;
/** For this long before it's shut down, what else runs on the Mac is looked at too, each check. */
const LOOK_MS = 5 * 60_000;
const CHECK_MS = 60_000;

interface Started {
    udid: string;
    /** The project (peers.projectOf) of the session that started it. */
    project: string;
    /** This boot of it: its launchd's pid and start. */
    pid: number;
    since: string;
}

export interface Proc {
    pid: number;
    ppid: number;
    since: string;
    args: string;
}

export interface LeftoversOptions {
    /** When Cavvy last used the device (ms; undefined: not since it started), or `true` while a window shows it. */
    used(udid: string): number | true | undefined;
    /** A session of the project is working. */
    working(project: string): boolean;
    shutdown(udid: string): Promise<void>;
    processes?: () => Promise<Proc[]>;
    now?: () => number;
    checkMs?: number;
}

const file = () => join(cavvyHome(), "simulator", "started.json");

/** This user's and the system's processes. The times are in one language and zone, so they compare as text. */
async function processes(): Promise<Proc[]> {
    const r = await run(["/bin/ps", "-axwwo", "pid=,ppid=,lstart=,args="], { timeoutMs: 10_000, env: { LC_ALL: "C", TZ: "UTC" } });
    if (r.code !== 0) throw new Error("ps failed");
    return parseProcesses(r.stdout);
}

export function parseProcesses(text: string): Proc[] {
    const out: Proc[] = [];
    for (const line of text.split("\n")) {
        const m = /^\s*(\d+)\s+(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(.*)$/.exec(line);
        if (m) out.push({ pid: Number(m[1]), ppid: Number(m[2]), since: m[3]!, args: m[4]! });
    }
    return out;
}

/** The launchd of the device's current boot, which everything on the device runs under. */
const launchdOf = (all: Proc[], udid: string) => all.find((p) => /^launchd_sim\s/.test(p.args) && p.args.includes(`/${udid}/`));

/** Something outside Cavvy that may be using it: Apple's window, Xcode's tools at work, or a program given the device. */
export function usedElsewhere(all: Proc[], udid: string): boolean {
    const launchd = launchdOf(all, udid);
    return all.some((p) => {
        if (/\/(DeviceHub|Simulator)\.app\/Contents\/MacOS\//.test(p.args) || /(^|\/)(xcodebuild|debugserver)(\s|$)/.test(p.args)) return true;
        return p !== launchd && p.ppid !== launchd?.pid && p.args.includes(udid);
    });
}

export class Leftovers {
    private list: Started[] = [];
    /** Since when each has been seen unused (no session of its project working, no window on it). */
    private quiet = new Map<string, number>();
    private timer?: ReturnType<typeof setInterval>;
    private checking = false;
    private stopped = false;
    private readonly now: () => number;
    private readonly processes: () => Promise<Proc[]>;

    constructor(private o: LeftoversOptions) {
        this.now = o.now ?? Date.now;
        this.processes = o.processes ?? processes;
        try {
            const kept = JSON.parse(readFileSync(file(), "utf-8")) as Started[];
            if (Array.isArray(kept)) this.list = kept.filter((s) => typeof s?.udid === "string" && typeof s.project === "string" && typeof s.pid === "number" && typeof s.since === "string");
        } catch {
            // none left
        }
        this.schedule();
    }

    stop() {
        this.stopped = true;
        clearInterval(this.timer);
    }

    /** An agent started the device, which was off. */
    async started(udid: string, project: string): Promise<void> {
        const launchd = launchdOf(await this.processes().catch(() => []), udid);
        if (!launchd || this.stopped) return;
        this.quiet.delete(udid);
        this.keep([...this.list.filter((s) => s.udid !== udid), { udid, project, pid: launchd.pid, since: launchd.since }]);
    }

    private keep(list: Started[]) {
        this.list = list;
        try {
            if (list.length) {
                mkdirSync(dirname(file()), { recursive: true });
                writeFileSync(file(), JSON.stringify(list));
            } else rmSync(file(), { force: true });
        } catch {
            // Not remembered past this run.
        }
        this.schedule();
    }

    private schedule() {
        if (!this.list.length || this.stopped) {
            clearInterval(this.timer);
            this.timer = undefined;
        } else if (!this.timer) {
            this.timer = setInterval(() => void this.check(), this.o.checkMs ?? CHECK_MS);
            this.timer.unref?.();
        }
    }

    /** Shuts down those unused long enough. The Mac's processes (a `ps`) are looked at only towards the end of that. */
    async check(): Promise<void> {
        if (this.checking) return;
        this.checking = true;
        try {
            for (const s of [...this.list]) {
                if (this.unused(s) < UNUSED_MS - LOOK_MS) continue;
                const all = await this.processes().catch(() => undefined);
                if (!all) return;
                const launchd = launchdOf(all, s.udid);
                // Shut down since, or started again by someone else: not an agent's any more.
                if (launchd?.pid !== s.pid || launchd.since !== s.since) {
                    this.forget(s);
                    continue;
                }
                if (usedElsewhere(all, s.udid)) {
                    this.quiet.set(s.udid, this.now());
                    continue;
                }
                // Not yet; or used while the processes were read.
                if (this.unused(s) < UNUSED_MS || this.stopped) continue;
                await this.o.shutdown(s.udid).then(() => this.forget(s), () => this.quiet.set(s.udid, this.now()));
            }
        } finally {
            this.checking = false;
        }
    }

    private forget(s: Started) {
        this.quiet.delete(s.udid);
        this.keep(this.list.filter((x) => x !== s));
    }

    /** How long it's been unused, as far as Cavvy knows (ms). */
    private unused(s: Started): number {
        const now = this.now(), used = this.o.used(s.udid);
        if (used === true || this.o.working(s.project)) {
            this.quiet.set(s.udid, now);
            return 0;
        }
        const quiet = this.quiet.get(s.udid);
        if (quiet === undefined) this.quiet.set(s.udid, now);
        return now - Math.max(quiet ?? now, used ?? 0);
    }
}
