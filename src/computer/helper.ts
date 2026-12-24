// Cavvy Computer Use, the small app that reads and uses other apps' windows (helper.swift): where it is, and one
// running copy of it for this Cavvy, whichever sessions use it. The desktop app carries it signed; run from source,
// it's built on first use with the Mac's own swiftc.

import { spawn, type ChildProcessByStdio } from "child_process";
import { createHash, randomBytes } from "crypto";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, writeFileSync } from "fs";
import { release } from "os";
import { dirname, join } from "path";
import type { Readable, Writable } from "stream";
import { paths } from "../config/paths";
import SOURCE from "./helper.swift" with { type: "text" };

export class ComputerError extends Error {}

export const HELPER_NAME = "Cavvy Computer Use";
const EXECUTABLE = "cavvy-computer-use";
/** The signed one's. macOS keeps the user's permission by this and the certificate: neither may change. */
export const HELPER_ID = "dev.cavvy.computer-use";
/** One without a certificate gets another, so it never stands in the signed one's place in macOS's list. */
export const LOCAL_HELPER_ID = `${HELPER_ID}.local`;

export function helperPlist(id: string, version: string): string {
    const entries: [string, string][] = [
        ["CFBundleIdentifier", id],
        ["CFBundleName", HELPER_NAME],
        ["CFBundleDisplayName", HELPER_NAME],
        ["CFBundleExecutable", EXECUTABLE],
        ["CFBundleIconFile", "icon"],
        ["CFBundlePackageType", "APPL"],
        ["CFBundleShortVersionString", version],
        ["CFBundleVersion", version],
        ["LSMinimumSystemVersion", "13.0"],
    ];
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
${entries.map(([k, v]) => `<key>${k}</key><string>${v}</string>`).join("\n")}
<key>LSUIElement</key><true/>
</dict></plist>
`;
}

/** The program inside the helper's app folder. */
export const helperProgram = (app: string) => join(app, "Contents", "MacOS", EXECUTABLE);

async function exec(cmd: string[], timeoutMs: number): Promise<{ code: number; text: string }> {
    const p = Bun.spawn(cmd, { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, text: `${out}${err}`.trim() };
}

/** Compiles the helper's program (pack.ts does too, for the desktop app). */
export function compileCommand(source: string, out: string, arch: string = process.arch): string[] {
    return ["xcrun", "swiftc", "-O", "-swift-version", "5", "-suppress-warnings", "-target", `${arch === "arm64" ? "arm64" : "x86_64"}-apple-macos13.0`, "-o", out, source];
}

/** The one the desktop app carries, beside the server's program. */
function carried(): string | undefined {
    const app = join(dirname(process.execPath), "..", "Helpers", `${HELPER_NAME}.app`);
    return existsSync(helperProgram(app)) ? app : undefined;
}

/** Whether this Mac can have the helper: it's carried, or there are tools to build it with. */
export function helperLikely(): boolean {
    if (process.platform !== "darwin") return false;
    return Boolean(process.env.CAVVY_COMPUTER_HELPER || carried() || existsSync("/Library/Developer/CommandLineTools/usr/bin/swiftc") || existsSync("/Applications/Xcode.app"));
}

let building: Promise<string> | undefined;

async function helperApp(): Promise<string> {
    const given = process.env.CAVVY_COMPUTER_HELPER || carried();
    if (given) return given;
    const hash = createHash("sha256").update(SOURCE).digest("hex").slice(0, 16);
    const dir = join(paths.home(), "computer-use");
    const app = join(dir, hash, `${HELPER_NAME}.app`);
    if (existsSync(helperProgram(app))) return app;
    building ??= build(dir, hash, app).finally(() => (building = undefined));
    return building;
}

async function build(dir: string, hash: string, app: string): Promise<string> {
    const tmp = join(dir, `.build-${randomBytes(4).toString("hex")}`);
    const made = join(tmp, `${HELPER_NAME}.app`);
    mkdirSync(join(made, "Contents", "MacOS"), { recursive: true, mode: 0o700 });
    try {
        const source = join(tmp, "helper.swift");
        writeFileSync(source, SOURCE, { mode: 0o600 });
        writeFileSync(join(made, "Contents", "Info.plist"), helperPlist(LOCAL_HELPER_ID, "1.0.0"));
        const r = await exec(compileCommand(source, helperProgram(made)), 180_000);
        if (r.code !== 0) throw new ComputerError(`Couldn't build Cavvy's computer use helper: ${r.text.split("\n").find((l) => /error/.test(l))?.trim() ?? "swiftc failed. Install Apple's command line tools: xcode-select --install"}`);
        const signed = await exec(["codesign", "--force", "--sign", "-", made], 30_000);
        if (signed.code !== 0) throw new ComputerError("Couldn't sign Cavvy's computer use helper.");
        mkdirSync(join(dir, hash), { recursive: true, mode: 0o700 });
        rmSync(app, { recursive: true, force: true });
        renameSync(made, app);
        for (const name of readdirSync(dir)) if (/^[0-9a-f]{16}$/.test(name) && name !== hash) rmSync(join(dir, name), { recursive: true, force: true });
        return app;
    } finally {
        rmSync(tmp, { recursive: true, force: true });
    }
}

// ---------------------------------------------------------------------------

export type Reply = Record<string, unknown>;

interface Pending {
    resolve: (r: Reply) => void;
    reject: (e: Error) => void;
}

/** How long one command may take: typing a long text, or an app that answers slowly. */
const COMMAND_MS = 60_000;
/** It ends when nothing has used it for a while. */
const IDLE_MS = 5 * 60_000;

class Running {
    private seq = 0;
    private pending = new Map<number, Pending>();
    private rest = "";
    private ended = false;
    private refused = false;
    readonly ready: Promise<void>;

    constructor(private child: ChildProcessByStdio<Writable, Readable, null>, onEnd: () => void) {
        let ok!: () => void, no!: (e: Error) => void;
        this.ready = new Promise((a, b) => ((ok = a), (no = b)));
        this.ready.catch(() => undefined);
        child.stdin.on("error", () => undefined);
        child.stdout.setEncoding("utf8");
        child.stdout.on("data", (d: string) => {
            // Joined once a line is whole: a picture comes in many pieces.
            const at = d.lastIndexOf("\n");
            if (at < 0) return void (this.rest += d);
            const lines = (this.rest + d.slice(0, at)).split("\n");
            this.rest = d.slice(at + 1);
            for (const l of lines) this.take(l, ok);
        });
        const end = () => {
            if (this.ended) return;
            this.ended = true;
            const e = new ComputerError(this.refused ? "Cavvy's computer use helper only works with the Cavvy it came with." : "Cavvy's computer use helper stopped. Try again.");
            no(e);
            for (const p of this.pending.values()) p.reject(e);
            this.pending.clear();
            onEnd();
        };
        child.on("exit", end);
        child.on("error", end);
    }

    get alive(): boolean {
        return !this.ended;
    }

    private take(line: string, ready: () => void) {
        let m: Reply;
        try {
            m = JSON.parse(line) as Reply;
        } catch {
            return;
        }
        if (m.event === "ready") return ready();
        if (m.event === "refused") return void (this.refused = true);
        const p = this.pending.get(Number(m.id));
        if (!p) return;
        this.pending.delete(Number(m.id));
        if (typeof m.error === "string") p.reject(new ComputerError(m.error));
        else p.resolve(m);
    }

    call(command: Reply, signal?: AbortSignal): Promise<Reply> {
        const id = ++this.seq;
        let sent = false;
        return new Promise((resolve, reject) => {
            const done = () => {
                clearTimeout(timer);
                signal?.removeEventListener("abort", stop);
                this.pending.delete(id);
            };
            const timer = setTimeout(() => {
                done();
                // Stuck in an app that doesn't answer: the next call gets a new one.
                this.stop();
                reject(new ComputerError("The app didn't answer in time."));
            }, COMMAND_MS);
            const stop = () => {
                if (sent) this.child.stdin.write(`{"cmd":"cancel","of":${id}}\n`);
                done();
                reject(new ComputerError("Interrupted by user."));
            };
            this.pending.set(id, { resolve: (r) => (done(), resolve(r)), reject: (e) => (done(), reject(e)) });
            if (signal?.aborted) return stop();
            signal?.addEventListener("abort", stop, { once: true });
            sent = true;
            this.child.stdin.write(`${JSON.stringify({ ...command, id })}\n`);
        });
    }

    stop() {
        if (this.ended) return;
        this.child.stdin.end();
        const child = this.child;
        setTimeout(() => {
            if (!this.ended) child.kill("SIGKILL");
        }, 3000).unref?.();
    }
}

let running: Running | undefined;
let starting: Promise<Running> | undefined;
let idle: ReturnType<typeof setTimeout> | undefined;

let starts = 0;

const launch = async (onEnd: () => void) => new Running(spawn(helperProgram(await helperApp()), [], { stdio: ["pipe", "pipe", "ignore"] }), onEnd);

async function start(): Promise<Running> {
    const r: Running = await launch(() => {
        if (running === r) running = undefined;
    });
    running = r;
    starts++;
    await r.ready;
    return r;
}

/** Which helper is running, 0 for none: what one knew (refs, what the user did since) is gone with it. */
export const helperRun = () => (running?.alive ? starts : 0);

/** Runs a command on the helper, starting it when it isn't running. */
export async function callHelper(command: Reply, signal?: AbortSignal): Promise<Reply> {
    if (signal?.aborted) throw new ComputerError("Interrupted by user.");
    clearTimeout(idle);
    try {
        if (running?.alive) await running.ready;
        else await (starting ??= start().finally(() => (starting = undefined)));
        return await running!.call(command, signal);
    } finally {
        clearTimeout(idle);
        idle = setTimeout(stopHelper, IDLE_MS);
        idle.unref?.();
    }
}

/** Tells it something, if it's running. */
export function tellHelper(command: Reply) {
    if (running?.alive) void running.call(command).catch(() => undefined);
}

export function stopHelper() {
    clearTimeout(idle);
    running?.stop();
    running = undefined;
}

// ---------------------------------------------------------------------------

/** What macOS allows the helper. */
export interface ComputerAccess {
    control: boolean;
    screen: boolean;
}

/** Asked anew of macOS: a running helper is told only when it starts whether it may record the screen. */
export async function computerAccess(): Promise<ComputerAccess> {
    const said = (r: Reply) => ({ control: r.control === true, screen: r.screen === true });
    const now = said(await callHelper({ cmd: "status" }));
    if (now.control && now.screen) return now;
    // Another is asked, and takes the running one's place only when it's allowed more: agents' refs are the old one's.
    const other = await launch(() => undefined);
    try {
        await other.ready;
        const then = said(await other.call({ cmd: "status" }));
        if ((then.control && !now.control) || (then.screen && !now.screen)) stopHelper();
        return then;
    } finally {
        other.stop();
    }
}

const PANES = { control: "Privacy_Accessibility", screen: "Privacy_ScreenCapture" };

/** Has macOS ask the user for a permission, and opens its page in System Settings, where the switch is. */
export async function askForAccess(what: keyof ComputerAccess): Promise<void> {
    await callHelper({ cmd: "ask", what });
    if (process.env.CAVVY_COMPUTER_HELPER_QUIET) return;
    await exec(["open", `x-apple.systempreferences:com.apple.settings.PrivacySecurity.extension?${PANES[what]}`], 10_000).catch(() => undefined);
}

/** What macOS calls the permission to control apps: renamed in macOS 27 (whose Darwin is 27 too). */
export function controlName(): string {
    return Number(release().split(".")[0]) >= 27 ? "Device Control and Data Access" : "Accessibility";
}
