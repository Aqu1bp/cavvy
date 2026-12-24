// Keeps the computer from going to sleep on its own while sessions work (the "keepAwake" setting, on by default), so
// a long run isn't cut off by a laptop left alone. Only idle sleep is held off: the display still sleeps, and closing
// the lid or choosing Sleep still does. It's one process held while anything works, started and stopped as the first
// session starts working and the last one stops: on macOS `caffeinate -i -w <pid>`, on Linux `systemd-inhibit` around
// a `cat` reading a pipe from Cavvy. Neither outlives Cavvy: caffeinate watches its pid, and the cat ends when the
// pipe closes, as it does when Cavvy ends however it ends; it's also stopped as Cavvy exits. Elsewhere there's nothing
// to start, and the setting says it isn't available.
//
// A session using the Mac's apps (src/computer) needs the screen too: once the display sleeps or the screen saver starts, macOS locks the
// screen (where it's set to), and behind the lock apps show no windows to read or click. So from a Mac-app call until
// SCREEN_STAYS_MS after the last one, while something works, the display is held as well (`caffeinate -d`). The login
// window looks for exactly that before it starts the screen saver: its log says "PMDisplaySleepIsBlocked" and, with
// nothing held, "starting screen saver due to user idle", then locks.

import { accessSync, constants } from "fs";
import { homedir } from "os";
import { join } from "path";
import { loadScope } from "../config/settings";

/** A running inhibitor. */
export interface Inhibitor {
    /** Settles when it ends, whoever ended it. */
    exited: Promise<unknown>;
    /** Ends it (it's let go of first, so its end isn't taken for a failure). */
    stop(): void;
}

/** Starts an inhibitor: throws when it can't (not installed). */
export type InhibitorSpawn = (argv: string[]) => Inhibitor;

/** How long after a session last used a Mac app the screen is still kept on: an agent thinks, or builds, between two. */
export const SCREEN_STAYS_MS = 10 * 60_000;

/** What holds the computer awake on `platform` while `pid` (Cavvy) runs, and with `screen` its display; undefined where nothing does. */
export function inhibitorCommand(platform: NodeJS.Platform, pid: number, screen = false): string[] | undefined {
    if (platform === "darwin") return ["/usr/bin/caffeinate", ...(screen ? ["-d"] : []), "-i", "-w", String(pid)];
    if (platform === "linux") return ["systemd-inhibit", "--what=idle:sleep", "--who=Cavvy", "--why=Agents are working", "--mode=block", "cat"];
    return undefined;
}

/** Where the system's own commands are, looked in first: what's installed there is what's meant, whatever PATH says. */
const SYSTEM_DIRS = ["/usr/bin", "/bin"];

const executable = (path: string) => {
    try {
        accessSync(path, constants.X_OK);
        return true;
    } catch {
        return false;
    }
};

/**
 * The path `bin` runs from: itself when it's a path; else the system's own copy (/usr/bin, /bin) when there's one, else
 * the first on PATH as it is now (the login shell's, once the server has adopted it: src/server/login-env.ts).
 * Undefined when there's none. A spawn given this path runs what was found, not what the PATH the process started
 * with would find.
 */
export function findBin(bin: string, o: { dirs?: string[]; PATH?: string } = {}): string | undefined {
    if (bin.includes("/")) return executable(bin) ? bin : undefined;
    for (const dir of o.dirs ?? SYSTEM_DIRS) {
        const path = join(dir, bin);
        if (executable(path)) return path;
    }
    return Bun.which(bin, { PATH: o.PATH ?? process.env.PATH ?? "" }) ?? undefined;
}

const spawnInhibitor: InhibitorSpawn = (argv) => {
    // stdin a pipe that only Cavvy holds: the cat under systemd-inhibit reads it until Cavvy ends.
    const p = Bun.spawn(argv, { stdin: "pipe", stdout: "ignore", stderr: "ignore" });
    return {
        exited: p.exited,
        stop() {
            try {
                void p.stdin.end();
            } catch {
                // already closed
            }
            p.kill();
        },
    };
};

export interface KeepAwakeOptions {
    platform?: NodeJS.Platform;
    pid?: number;
    spawn?: InhibitorSpawn;
    /** Whether the setting is on: read when something starts working with nothing held, and on refresh(). */
    enabled?: () => boolean;
    /** Where a command runs from (findBin): what's checked for being available is what's run. */
    find?: (bin: string) => string | undefined;
    log?: (msg: string) => void;
    now?: () => number;
}

/** The setting as the user's settings have it: on unless turned off. */
export function keepAwakeSetting(): boolean {
    return loadScope("user", homedir()).keepAwake !== false;
}

export class KeepAwake {
    private working = new Set<unknown>();
    private held?: Inhibitor;
    /** It couldn't start, or ended by itself (refused): not tried again until the setting is turned off and on. */
    private failed = false;
    private exitHook = false;
    /** The commands with their programs found, once they are: looked up once, for both available() and running it. */
    private found: { plain?: string[]; screen?: string[] } = {};
    /** The screen is kept on until then (a Mac app was used), while something works. */
    private screenUntil = 0;
    private screenTimer?: ReturnType<typeof setTimeout>;
    /** What's held holds the screen too. */
    private heldScreen = false;

    constructor(private o: KeepAwakeOptions = {}) {}

    private get argv(): string[] | undefined {
        return inhibitorCommand(this.o.platform ?? process.platform, this.o.pid ?? process.pid);
    }

    private now(): number {
        return (this.o.now ?? Date.now)();
    }

    /** The command to run, its program (and on Linux the cat it runs) as paths; undefined while its program isn't found. */
    private command(screen = false): string[] | undefined {
        const kind = screen ? "screen" : "plain";
        if (this.found[kind]) return this.found[kind];
        const argv = inhibitorCommand(this.o.platform ?? process.platform, this.o.pid ?? process.pid, screen);
        if (!argv) return undefined;
        const find = this.o.find ?? ((bin: string) => findBin(bin));
        const bin = find(argv[0]!);
        if (!bin) return undefined;
        const rest = argv.slice(1);
        // systemd-inhibit runs its command by name from the PATH it was given, which may not be the one that found it.
        if (rest.at(-1) === "cat") rest[rest.length - 1] = find("cat") ?? "cat";
        return (this.found[kind] = [bin, ...rest]);
    }

    /**
     * A session used a Mac app: the screen stays on, and so unlocked, for `ms` from now, while something works. Only a
     * Mac has apps to use; elsewhere it does nothing.
     */
    screen(ms = SCREEN_STAYS_MS) {
        if ((this.o.platform ?? process.platform) !== "darwin" || !this.working.size) return;
        this.screenUntil = this.now() + ms;
        clearTimeout(this.screenTimer);
        // Past it, the display is let go and the computer alone is held.
        this.screenTimer = setTimeout(() => this.update(), ms + 50);
        this.screenTimer.unref?.();
        this.update();
    }

    /** Whether the screen is being kept on now. */
    get holdingScreen(): boolean {
        return Boolean(this.held) && this.heldScreen;
    }

    /** Whether `key` (a session: anything that tells it apart) is working now. Only a change does anything. */
    set(key: unknown, working: boolean) {
        if (working === this.working.has(key)) return;
        if (working) this.working.add(key);
        else this.working.delete(key);
        this.update();
    }

    /** Nothing that key held is working any more (sessions closed, a server stopping). */
    releaseAll(keys: Iterable<unknown>) {
        let changed = false;
        for (const k of keys) changed = this.working.delete(k) || changed;
        if (changed) this.update();
    }

    /** The setting changed: started or stopped to match, and one that failed is tried again. */
    refresh() {
        if (!this.enabled()) this.failed = false;
        this.update(true);
    }

    /** Whether it can work on this computer, as far as is known: false where there's nothing to run, it isn't installed, or it was refused. */
    available(): boolean {
        return !this.failed && Boolean(this.command());
    }

    /** Whether it's holding the computer awake now. */
    get holding(): boolean {
        return Boolean(this.held);
    }

    /** Lets go now (Cavvy is exiting). */
    stop() {
        const held = this.held;
        this.held = undefined;
        this.heldScreen = false;
        held?.stop();
    }

    /** Nothing works: what was held is let go, and the screen isn't asked for by the next thing that works. */
    private idle() {
        this.screenUntil = 0;
        clearTimeout(this.screenTimer);
        this.screenTimer = undefined;
        this.stop();
    }

    private enabled(): boolean {
        if (!this.o.enabled && process.env.CAVVY_NO_KEEP_AWAKE === "1") return false;
        try {
            return (this.o.enabled ?? keepAwakeSetting)();
        } catch {
            return true;
        }
    }

    private update(reread = false) {
        if (!this.working.size) return this.idle();
        const screen = this.now() < this.screenUntil;
        if (this.held) {
            if (reread && !this.enabled()) return this.stop();
            if (screen === this.heldScreen) return;
        }
        if (this.failed || !this.enabled()) return;
        const argv = this.command(screen);
        if (!argv) {
            this.failed = true;
            if (this.argv) this.o.log?.(`Keeping the computer awake: ${this.argv[0]} isn't installed.`);
            return;
        }
        // Holding already, without the screen or with it: the other one starts before this one stops, so there's no
        // moment with nothing held.
        const before = this.held;
        let held: Inhibitor;
        try {
            held = (this.o.spawn ?? spawnInhibitor)(argv);
        } catch (e) {
            this.failed = true;
            this.o.log?.(`Keeping the computer awake: couldn't run ${argv[0]}: ${(e as Error).message}`);
            return;
        }
        this.held = held;
        this.heldScreen = screen;
        before?.stop();
        if (!this.exitHook) {
            this.exitHook = true;
            process.once("exit", () => this.stop());
        }
        void held.exited.then(
            () => this.ended(held),
            () => this.ended(held),
        );
    }

    /** It ended. Not stopped by Cavvy: refused (no permission, no session manager) or ended from outside. */
    private ended(held: Inhibitor) {
        if (this.held !== held) return;
        this.held = undefined;
        this.heldScreen = false;
        this.failed = true;
        this.o.log?.(`Keeping the computer awake: ${(this.found.plain ?? this.found.screen)?.[0]} ended by itself; not trying again.`);
    }
}

/** Cavvy's one keep-awake: every front end's sessions count in it. */
export const keepAwake = new KeepAwake();
