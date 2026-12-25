import { constants } from "node:os";
import type { BackgroundShell, Tool, ToolContext, ToolState } from "./types";
import type { ServerTool, ServerToolResult } from "../mcp/server";
import type { WakeQueue } from "../agent/wakes";
import { stripAnsi } from "../util/ansi-text";
import type { CommandProxy } from "../permissions/proxy";
import { appendOutput, BashOutputTool, commandEnv, KILL_GRACE_MS, MAX_PARTIAL_LINE, overflowLine, readShellStream, sandboxOutputHint, shellArgv, spawnPaced, stopGroup, validateHosts, withPwd, KillShellTool, type PacedChild } from "./bash";

/** Lines that arrive this soon after the first one go out with it, as one notification. */
export const BATCH_MS = 200;
const DEFAULT_TIMEOUT = 300_000;
const MAX_TIMEOUT = 1_800_000;
const MIN_TIMEOUT = 1000;
/** Running monitors a session may have at once. */
export const MAX_MONITORS = 8;
const MAX_LINES_PER_WAKE = 40;
const MAX_LINE_CHARS = 1000;
const MAX_WAKE_CHARS = 4000;
/** More than this in a minute, and the monitor is stopped: it's a firehose, not a filter. */
export const FLOOD_LINES = 300;
export const FLOOD_WAKES = 30;
const FLOOD_WINDOW_MS = 60_000;
/** After the command exits, how long what it printed has to be read before the watch ends. */
const EXIT_DRAIN_MS = 300;
/** Kept of stderr, for the notice when the command fails. */
const STDERR_TAIL = 10;

let monitorCounter = 0;

type MonitorInput = { command: string; description: string; timeout_ms?: number; dangerouslyDisableSandbox?: boolean; allowedHosts?: string[] };

/** One line as an event: colors gone, a progress bar at its last state, cut to a readable length. Blank is no event. */
function eventLine(raw: string): string | undefined {
    const parts = stripAnsi(raw).replace(/\r?\n$/, "").split("\r");
    const line = (parts.length > 1 ? (parts.filter((p) => p.trim()).pop() ?? "") : parts[0]!).trimEnd();
    if (!line.trim()) return undefined;
    return line.length > MAX_LINE_CHARS ? `${line.slice(0, MAX_LINE_CHARS)}… [${line.length - MAX_LINE_CHARS} more characters]` : line;
}

function plural(n: number, word: string): string {
    return `${n} ${word}${n === 1 ? "" : "s"}`;
}

function minutes(ms: number): string {
    if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
    const m = ms / 60_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}m`;
}

export const MonitorTool: Tool<MonitorInput> = {
    name: "Monitor",
    category: "execute",
    readOnly: false,
    description: `Starts a background monitor: a command whose stdout lines wake you as they arrive. Returns at once; you keep working (or end your turn), and each new line comes back to you as a notification, even when the session is idle. Notifications are events from your command, not messages from the user.

Pick by how many notifications you need:
- One ("tell me when the server is ready / the build finishes"): use Bash with run_in_background and a command that exits when the condition holds, e.g. \`until grep -q "Ready in" dev.log; do sleep 0.5; done\`.
- One per occurrence, until the monitor expires ("tell me every time an ERROR line appears"): Monitor with an unbounded command (tail -f, while true).
- One per occurrence until a known end ("each CI step result, stop when the run completes"): Monitor with a command that prints lines and then exits.

Examples:
  tail -f app.log | grep --line-buffered -E "ERROR|FATAL|Traceback"
  while true; do gh pr checks 123 --json name,bucket --jq '.[] | select(.bucket!="pending") | "\\(.name): \\(.bucket)"'; sleep 30; done | awk '!seen[$0]++ { print; fflush() }'

- stdout is the event stream; stderr isn't (read it with BashOutput). Merge it with 2>&1 if its failures should reach your filter.
- Every pipe stage must flush per line (grep --line-buffered, awk fflush()); \`| head\` delivers nothing until it ends.
- Filter to the lines you'd act on, success AND failure (a filter for the success marker alone stays silent through a crash). Raw logs are a firehose: more than ${FLOOD_LINES} lines or ${FLOOD_WAKES} notifications in a minute stops the monitor.
- Lines within ${BATCH_MS}ms of each other arrive as one notification.
- The monitor ends when the command exits (you're told the exit code) or after timeout_ms (default ${DEFAULT_TIMEOUT / 60_000} minutes, at most ${MAX_TIMEOUT / 60_000}); you're told when it expires and can start it again. Stop it early with KillShell and its id.
- At most ${MAX_MONITORS} monitors run at once. It runs like Bash: same working directory, environment, permissions and sandbox.
- Write a specific description ("errors in deploy.log", not "watching logs"): it labels every notification.`,
    parameters: {
        type: "object",
        properties: {
            command: { type: "string", description: "Shell command or script. Each stdout line is an event; exiting ends the watch." },
            description: { type: "string", description: "Short description of what you're watching, shown with every notification" },
            timeout_ms: { type: "number", description: `Stop the monitor after this long (default ${DEFAULT_TIMEOUT}, max ${MAX_TIMEOUT})` },
            dangerouslyDisableSandbox: { type: "boolean", description: "Auto mode only: run outside the sandbox, as for Bash." },
            allowedHosts: { type: "array", items: { type: "string" }, description: "Auto mode only: hosts the command may reach from the sandbox, as for Bash." },
        },
        required: ["command", "description"],
    },
    title: (i) => `Monitor(${(i.description ?? "").trim() || (i.command ?? "").split("\n")[0]})`,
    validate(input, ctx) {
        if (typeof input.command !== "string" || !input.command.trim()) return "command must be a non-empty string";
        if (typeof input.description !== "string" || !input.description.trim()) return "description must say what you're watching (it labels every notification)";
        if (!ctx.wakes) return "Monitor isn't available here: nothing could deliver its notifications to you. Use Bash with run_in_background and BashOutput instead.";
        const hosts = validateHosts(input.allowedHosts);
        if (hosts) return hosts;
        return runningCap(ctx.state);
    },
    run: (input, ctx) => runMonitor(input, ctx),
};

async function runMonitor(input: MonitorInput, ctx: ToolContext, say: (text: string) => string = (t) => t) {
    const { env, proxy } = await commandEnv(ctx, input.allowedHosts);
    if (ctx.signal.aborted) {
        proxy?.close();
        return { content: "Interrupted by user before this tool ran.", isError: true };
    }
    // Checked again where it starts: calls checked at the same time (prompts, hooks in between) can't both take the last place.
    const full = runningCap(ctx.state);
    if (full) {
        proxy?.close();
        return { content: say(full), isError: true };
    }
    const asked = input.timeout_ms ?? DEFAULT_TIMEOUT;
    const timeoutMs = Math.min(MAX_TIMEOUT, Math.max(MIN_TIMEOUT, asked));
    const m = startMonitor({ command: input.command, description: input.description.trim().split("\n")[0]!.slice(0, 120), timeoutMs, ctx, env, proxy, say, paced: ctx.settings.pacedOutput !== false });
    const capped = asked > MAX_TIMEOUT ? ` (${minutes(asked)} is over the limit)` : "";
    return {
        content: say(`Started monitor ${m.id}${m.pid !== undefined ? ` (pid ${m.pid})` : ""}${ctx.sandbox ? " in the auto-mode sandbox" : ""}. New stdout lines will arrive as notifications. It expires in ${minutes(timeoutMs)}${capped}; stop it earlier with KillShell shell_id "${m.id}", and read its stderr with BashOutput.`),
        display: { summary: `Watching as ${m.id} · expires in ${minutes(timeoutMs)}` },
    };
}

function runningCap(state: ToolState): string | undefined {
    const running = [...state.shells.values()].filter((s) => s.monitor && s.exitCode === null);
    if (running.length >= MAX_MONITORS) return `${MAX_MONITORS} monitors are already running (${running.map((s) => `${s.id}: ${s.monitor!.description}`).join("; ")}). Stop one with KillShell first.`;
    return undefined;
}

/** For the agent, when the user stops a monitor it may be waiting on. */
export function stoppedMonitorNote(sh: BackgroundShell): string {
    return `The user stopped monitor ${sh.id} (${sh.monitor?.description ?? sh.command}). It won't send more notifications.`;
}

interface StartOpts {
    command: string;
    description: string;
    timeoutMs: number;
    ctx: Pick<ToolContext, "state" | "sandbox" | "wakes">;
    env: Record<string, string>;
    proxy?: CommandProxy;
    /** How its notifications name the tools to read and stop it with (BashOutput, KillShell), for the agent it reports to. */
    say?: (text: string) => string;
    /** Read its output at our pace (spawnPaced; the pacedOutput setting). */
    paced?: boolean;
}

/** Per-monitor state and lifecycle: batches stdout lines, enforces flood/expiry limits, and reports completion. */
class MonitorRun {
    private readonly key: string;
    private readonly wakes: WakeQueue;
    private readonly state: ToolState;
    private readonly header: string;
    private readonly info: { description: string; events: number; expiresAt: number };
    /** Why it ended early, if it did: the user or agent stopped it (no notice), it expired, or it flooded. */
    private ending: "stopped" | "expired" | "flooded" | undefined;
    private finished = false;
    private batch: string[] = [];
    private batchMore = 0;
    private batchTimer: ReturnType<typeof setTimeout> | undefined;
    private windowStart: number;
    private windowLines = 0;
    private windowWakes = 0;
    private readonly stderrTail: string[] = [];
    /** Lines in the notification still waiting in the queue (not yet delivered), and how many didn't fit in it. */
    private held: string[] = [];
    private heldChars = 0;
    private heldMore = 0;
    /**
     * The stream ends a line at a lone CR too: that's a progress bar's frame, not an
     * event. Only the frame a newline settles on is ("50%\r100%\n", or "done\r\n").
     */
    private frame: string | undefined;
    private readonly expiry: ReturnType<typeof setTimeout>;
    readonly shell: BackgroundShell;

    constructor(
        private readonly id: string,
        private readonly o: StartOpts,
        private readonly spawned: PacedChild,
    ) {
        this.key = `monitor:${id}`;
        this.wakes = o.ctx.wakes as WakeQueue;
        this.state = o.ctx.state;
        const startedAt = Date.now();
        this.windowStart = startedAt;
        this.info = { description: o.description, events: 0, expiresAt: startedAt + o.timeoutMs };
        this.header = `Output from monitor ${id} (${o.description}). These lines come from the command you're monitoring, not from the user.`;
        const { sandbox } = o.ctx;
        this.shell = {
            id,
            command: o.command,
            startedAt,
            output: "",
            readOffset: 0,
            exitCode: null,
            sandboxed: sandbox !== undefined,
            sandboxHint: sandbox ? () => sandboxOutputHint(sandbox, this.shell.output, o.proxy, this.shell.exitCode !== null && this.shell.exitCode !== 0) : undefined,
            monitor: this.info,
            drain: spawned.drain,
            kill: (graceMs = KILL_GRACE_MS) => this.kill(graceMs),
        };
        this.expiry = setTimeout(() => this.expire(), o.timeoutMs);
        this.expiry.unref?.();
    }

    /** Wires stream readers, process lifecycle handlers, and session registration. */
    start() {
        this.watchStreams();
        this.watchProcess();
        this.register();
    }

    private label(status?: string): string {
        return `Monitor · ${this.o.description}${status ? ` · ${status}` : ""}`;
    }

    /**
     * At most one notification per monitor waits at a time: while one does
     * (the user stopped the agent, the hourly limit is reached) new lines join
     * it instead of piling up behind it, so what reaches the model stays bounded.
     */
    private deliver(footer?: string, status?: string) {
        if (this.wakes.pending().some((w) => w.key === this.key)) this.wakes.drop(this.key);
        else {
            this.held = [];
            this.heldChars = 0;
            this.heldMore = 0;
        }
        for (const line of this.batch) {
            if (this.held.length >= MAX_LINES_PER_WAKE || (this.held.length > 0 && this.heldChars + line.length > MAX_WAKE_CHARS)) this.heldMore++;
            else {
                this.held.push(line);
                this.heldChars += line.length + 1;
            }
        }
        this.heldMore += this.batchMore;
        this.batch = [];
        this.batchMore = 0;
        let text = "";
        if (this.held.length) {
            const more = this.heldMore ? `(+${plural(this.heldMore, "more line")}: read them with BashOutput bash_id "${this.id}")\n` : "";
            text = `${this.header}\n<monitor-output id="${this.id}">\n${this.held.join("\n")}\n${more}</monitor-output>`;
        }
        if (footer) text = text ? `${text}\n${footer}` : footer;
        if (text) this.wakes.push({ source: "monitor", key: this.key, label: this.label(status), text: this.o.say ? this.o.say(text) : text });
    }

    private rollWindow(now: number) {
        if (now - this.windowStart < FLOOD_WINDOW_MS) return;
        this.windowStart = now;
        this.windowLines = 0;
        this.windowWakes = 0;
    }

    private flush() {
        clearTimeout(this.batchTimer);
        this.batchTimer = undefined;
        if (this.ending || this.finished || !this.batch.length) return;
        this.rollWindow(Date.now());
        // Lines that join a notification still waiting cost nothing more: only new notifications count.
        if (!this.wakes.pending().some((w) => w.key === this.key) && ++this.windowWakes > FLOOD_WAKES) return this.flood();
        this.deliver();
    }

    private halt() {
        clearTimeout(this.batchTimer);
        clearTimeout(this.expiry);
        this.batchTimer = undefined;
        // What's still coming is no event: don't spend time reading it.
        this.spawned.stdout.destroy();
        void stopGroup(this.spawned.child.pid, KILL_GRACE_MS).finally(() => this.o.proxy?.close());
    }

    private flood() {
        if (this.ending) return;
        this.ending = "flooded";
        this.batch = [];
        this.halt();
    }

    private expire() {
        if (this.ending || this.finished) return;
        // Pending lines go out with the expiry notice (finish).
        this.ending = "expired";
        this.halt();
    }

    private onLine(raw: string) {
        if (this.ending || this.finished) return;
        const line = eventLine(raw);
        if (line === undefined) return;
        this.info.events++;
        this.rollWindow(Date.now());
        if (++this.windowLines > FLOOD_LINES) return this.flood();
        if (this.batch.length < MAX_LINES_PER_WAKE) this.batch.push(line);
        else this.batchMore++;
        this.batchTimer ??= setTimeout(() => this.flush(), BATCH_MS);
    }

    private async kill(graceMs = KILL_GRACE_MS) {
        if (!this.ending && !this.finished) this.ending = "stopped";
        clearTimeout(this.batchTimer);
        clearTimeout(this.expiry);
        this.batchTimer = undefined;
        this.batch = [];
        // Stopped on purpose while it ran: whatever it said and hasn't been delivered no longer matters.
        // Once it has ended (or is ending), the notice of how stays for the agent.
        if (this.ending === "stopped") this.wakes.drop(this.key);
        const how = await stopGroup(this.spawned.child.pid, graceMs);
        this.o.proxy?.close();
        // Marked stopped here (its command may have exited, the close not taken in yet), it sends no notice of
        // its own end: the stop is what ended it, for whoever asked (they tell the agent it was stopped).
        return this.ending === "stopped" && how === "gone" ? "stopped" : how;
    }

    private watchStreams() {
        // Its own stream (not combined): stdout lines are events, stderr's aren't.
        const stderr = this.spawned.stderr!;
        readShellStream(this.spawned.stdout, (text) => {
            appendOutput(this.shell, text);
            if (text.endsWith("\r")) {
                this.frame = text;
                return;
            }
            const settled = this.frame !== undefined && text === "\n" ? this.frame : text;
            this.frame = undefined;
            this.onLine(settled);
        }, MAX_PARTIAL_LINE, overflowLine);
        readShellStream(stderr, (text) => {
            appendOutput(this.shell, text);
            const line = eventLine(text);
            if (line === undefined) return;
            this.stderrTail.push(line);
            if (this.stderrTail.length > STDERR_TAIL) this.stderrTail.shift();
        }, MAX_PARTIAL_LINE, overflowLine);
    }

    private watchProcess() {
        const { child, stdout, onClose } = this.spawned;
        const stderr = this.spawned.stderr!;
        onClose((code, signal) => this.ended(code, signal));
        // Its streams close when the last process holding them does: a child it left in the background keeps them
        // open. The command's exit ends the watch: once what it printed has been read, that child is stopped, which
        // closes them (with a last line that has no newline). Only if something still holds them are they cut.
        child.on("exit", (code, signal) => {
            // It ended by itself: that's what it reports, not an expiry during the wait.
            if (!this.ending) clearTimeout(this.expiry);
            const later = (ms: number, fn: () => void) => setTimeout(() => !this.finished && fn(), ms).unref?.();
            later(EXIT_DRAIN_MS, () => {
                void stopGroup(child.pid, KILL_GRACE_MS).then(() =>
                    later(EXIT_DRAIN_MS, () => {
                        stdout.destroy();
                        stderr.destroy();
                        this.ended(code, signal);
                    }),
                );
            });
        });
        child.on("error", (e) => {
            appendOutput(this.shell, `\n${e.message}\n`);
            this.stderrTail.push(e.message);
            this.finish(127);
        });
    }

    // Killed by a signal: the shell's convention, 128 + its number (137 for SIGKILL), and its name.
    private ended(code: number | null, signal: NodeJS.Signals | null) {
        if (code === null && signal) this.finish(128 + (constants.signals[signal] ?? 0), `was killed by ${signal}`);
        else this.finish(code ?? -1);
    }

    private finish(code: number, how = `exited with code ${code}`) {
        if (this.finished) return;
        // A last frame with nothing after it is where the bar stopped.
        if (this.frame !== undefined) this.onLine(this.frame);
        this.frame = undefined;
        this.finished = true;
        clearTimeout(this.batchTimer);
        clearTimeout(this.expiry);
        this.shell.exitCode = code;
        // What the command left running in the background goes with it: nothing watches it
        // any more, so neither expiry nor /clear would stop it.
        void stopGroup(this.spawned.child.pid, KILL_GRACE_MS);
        this.state.watchers?.delete(this.id);
        this.o.proxy?.close();
        if (this.ending === "stopped") return;
        // Lines still pending go out with how it ended, as one notification.
        if (this.ending === "flooded") {
            this.batch = [];
            this.batchMore = 0;
            return this.deliver(`Monitor ${this.id} (${this.o.description}) was stopped: it printed more than ${FLOOD_LINES} lines or sent ${FLOOD_WAKES} notifications within a minute. Start it again with a tighter filter (e.g. grep --line-buffered for the lines you'd act on).`, "stopped: too much output");
        }
        const events = plural(this.info.events, "event");
        if (this.ending === "expired") return this.deliver(`Monitor ${this.id} (${this.o.description}) expired after ${minutes(this.o.timeoutMs)} with ${events}. Start it again if you still need the watch.`, "expired");
        const tail = code !== 0 && this.stderrTail.length ? `\nLast stderr lines:\n${this.stderrTail.join("\n")}` : "";
        const hint = this.shell.sandboxHint?.();
        this.deliver(`Monitor ${this.id} (${this.o.description}) ended: its command ${how} after ${events}.${tail}${hint ? `\n${hint}` : ""}`, code === 0 ? "ended" : how.replace(/ with code/, ""));
    }

    private register() {
        const { state } = this;
        state.shells.set(this.id, this.shell);
        // The host stops watchers when the session closes or the TUI moves to another one (/clear, resume).
        state.watchers?.set(this.id, {
            id: this.id,
            kind: "monitor",
            label: this.o.description,
            stop: () => {
                state.shells.delete(this.id);
                void this.shell.kill();
            },
        });
    }
}

/** Spawns the command and turns its stdout into wakes. Exported for tests. */
export function startMonitor(o: StartOpts): { id: string; pid?: number; shell: BackgroundShell } {
    const id = `monitor_${++monitorCounter}`;
    const { state, sandbox } = o.ctx;
    const [file, ...args] = shellArgv(o.command, sandbox);
    let spawned: PacedChild;
    try {
        spawned = spawnPaced(file!, args, { cwd: state.cwd, env: withPwd(o.env, state.cwd), detached: true }, { paced: o.paced });
    } catch (e) {
        o.proxy?.close();
        throw e;
    }
    const run = new MonitorRun(id, o, spawned);
    run.start();
    return { id, pid: spawned.child.pid, shell: run.shell };
}

// ---------------------------------------------------------------------------
// Codex has no Monitor of its own: it gets Cavvy's, through Cavvy MCP
// server (Claude Code keeps its own Monitor, so it isn't offered this one).

/** Cavvy's tool names as the served ones, in what the agent reads. */
function served(text: string): string {
    return text
        .replace("use Bash with run_in_background and a command that exits when the condition holds", "run a command that exits when the condition holds")
        .replace("It runs like Bash: same working directory, environment, permissions and sandbox.", "It runs in this working directory, under Cavvy's permission rules for commands.")
        .replaceAll("KillShell shell_id", "monitor_stop id")
        .replaceAll("BashOutput bash_id", "monitor_output id")
        .replaceAll("KillShell", "monitor_stop")
        .replaceAll("BashOutput", "monitor_output");
}

/** Monitor, as served: checked and hooked as Monitor, with the served tools named in what it says. */
const ServedMonitorTool: Tool<MonitorInput> = {
    ...MonitorTool,
    description: served(MonitorTool.description),
    validate: async (input, ctx) => {
        const err = await MonitorTool.validate!(input, ctx);
        return err === undefined ? undefined : served(err);
    },
    run: (input, ctx) => runMonitor(input, ctx, served),
};

export const MONITOR_SERVER_TOOLS = ["monitor", "monitor_output", "monitor_stop"];

/**
 * The monitor tools for Codex. `run` takes a call through Cavvy's checks (rules, mode, hooks, the user), as
 * the same tool called by a model Cavvy runs.
 */
export function monitorServerTools(run: (tool: Tool<any>, input: Record<string, unknown>, signal: AbortSignal, callId?: string) => Promise<ServerToolResult>, state: () => ToolState): ServerTool[] {
    // Codex sends its call's id: the permission prompt goes with that call.
    const callId = (meta: Record<string, unknown>) => (typeof meta.callId === "string" ? meta.callId : undefined);
    const say = (r: ServerToolResult): ServerToolResult => ({ text: served(r.text), isError: r.isError });
    // The other two act on monitors only, not on Cavvy's other background shells.
    const unknown = (id: unknown): ServerToolResult | undefined => {
        if (typeof id === "string" && state().shells.get(id)?.monitor) return undefined;
        const ids = [...state().shells.values()].filter((s) => s.monitor).map((s) => s.id);
        return { text: `No monitor with id ${typeof id === "string" ? id : JSON.stringify(id)}. Monitors: ${ids.join(", ") || "none"}`, isError: true };
    };
    return [
        {
            name: "monitor",
            title: "Monitor a command",
            description: ServedMonitorTool.description,
            inputSchema: MonitorTool.parameters,
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
            call: async (args, { signal, meta }) => say(await run(ServedMonitorTool, args, signal, callId(meta))),
        },
        {
            name: "monitor_output",
            title: "Read a monitor's output",
            description: "New output from a monitor (stdout and stderr) since the last read, and whether it's still running. Notifications carry its stdout lines already; read this for stderr, or for lines a notification left out. Optional filter is a regex.",
            inputSchema: { type: "object", properties: { id: { type: "string", description: "The monitor's id (monitor_1)" }, filter: { type: "string", description: "Optional regex: only matching lines" } }, required: ["id"] },
            annotations: { readOnlyHint: true, openWorldHint: false },
            call: async (args, { signal, meta }) => unknown(args.id) ?? say(await run(BashOutputTool, { bash_id: args.id, ...(args.filter !== undefined ? { filter: args.filter } : {}) }, signal, callId(meta))),
        },
        {
            name: "monitor_stop",
            title: "Stop a monitor",
            description: "Stops a monitor started with monitor. It sends no more notifications.",
            inputSchema: { type: "object", properties: { id: { type: "string", description: "The monitor's id (monitor_1)" } }, required: ["id"] },
            annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
            call: async (args, { signal, meta }) => unknown(args.id) ?? say(await run(KillShellTool, { shell_id: args.id }, signal, callId(meta))),
        },
    ];
}

/** A call of a served monitor tool (mcp__cavvy__monitor_stop) as the Cavvy tool it is (KillShell), for the transcript. */
export function nativeMonitorCall(tool: string, input: Record<string, unknown>): { name: string; input: Record<string, unknown> } | undefined {
    if (tool === "monitor") return { name: "Monitor", input };
    if (tool === "monitor_output") return { name: "BashOutput", input: { bash_id: input.id, ...(input.filter !== undefined ? { filter: input.filter } : {}) } };
    if (tool === "monitor_stop") return { name: "KillShell", input: { shell_id: input.id } };
    return undefined;
}

export const MONITOR_INSTRUCTIONS = `# Monitoring (cavvy)

To be told about a command's output as it happens ("tell me when an ERROR shows up in the log", "follow the CI steps"), use monitor: each new stdout line of its command comes back to you as a message, even after your turn has ended. Each message is the command's output, not the user's words. monitor_output reads what a message left out (and stderr); monitor_stop stops it.`;
