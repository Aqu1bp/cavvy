// What the session shows for its shells and background tasks, and when to look again.
import type { Agent } from "../agent/agent";
import type { BackgroundStop } from "../backends/types";
import type { ToolCallPart } from "../providers/types";
import { killAllShells } from "../tools/bash";
import { stoppedMonitorNote } from "../tools/monitor";
import type { ToolState } from "../tools/types";
import { redact } from "../util/redact";
import { endLeftRunning, leftNotice } from "../util/session-processes";
import type { BackgroundTaskInfo, SessionState, ToolBlock } from "./protocol";

interface BackgroundHost {
    id: string;
    tools: Pick<ToolState, "shells" | "background">;
    agent(): Pick<Agent, "delegatedTasks" | "backgroundTasks" | "stopBackground" | "addReminder"> | undefined;
    closed(): boolean;
    liveSessions(): boolean;
    state(): Pick<SessionState, "shells" | "backgroundTasks">;
    setState(patch: Partial<Pick<SessionState, "shells" | "backgroundTasks">>): void;
    workChanged(): void;
    notify(task: BackgroundTaskInfo): void;
    notice(message: string, level: "info"): void;
    endAgentsGone(tasks: readonly BackgroundTaskInfo[]): void;
}

export class Background {
    private shellTimer?: ReturnType<typeof setInterval>;
    /** Background shell id -> the description of the call that started it, whole (a block's input is cut). */
    private shellDescriptions = new Map<string, string>();
    /** What the 2 s look at the background last saw: the shells' and delegated tasks' states (see syncShells). */
    private shellsSeen?: string;

    private readonly unsubscribe?: () => void;

    constructor(private readonly host: BackgroundHost) {
        this.unsubscribe = host.tools.background?.onChange(() => this.syncBackground());
    }

    /** A Bash call that started a background shell: what it said it was, for the calls that check on it. */
    noteShell(call: ToolCallPart, summary: string | undefined) {
        const shell = call.name === "Bash" ? /^Running in background as (\S+)$/.exec(summary ?? "")?.[1] : undefined;
        const description = (call.input as { description?: unknown } | undefined)?.description;
        if (shell && typeof description === "string" && description.trim()) this.shellDescriptions.set(shell, description);
    }

    /** For a call about a background shell: the shell, as the call that started it described it. */
    jobOf(call: ToolCallPart): Pick<ToolBlock, "job"> {
        if (call.name !== "BashOutput" && call.name !== "KillShell") return {};
        const input = (call.input ?? {}) as Record<string, unknown>;
        const id = String(input.bash_id ?? input.shell_id ?? "");
        const shell = this.host.tools.shells.get(id);
        if (!shell) return {};
        // Redacted whole, before it's cut: a secret registered since, across the cut, would otherwise show its first part.
        const d = shell.monitor?.description ?? this.shellDescriptions.get(id);
        const label = redact(d ?? shell.command).trim().split("\n")[0]!.slice(0, 120);
        return { job: { label, startedAt: shell.startedAt } };
    }

    /**
     * The shells as the views show them, and the background list. `tick`: the 2 s look while one runs, which only has to
     * catch what nothing announces (a shell ending, a monitor's events): with none of that changed, it stops there.
     * In full each time, it was 12% of the server's CPU with 150 sessions each running a command (profiled).
     */
    syncShells(tick = false) {
        const seen =
            [...this.host.tools.shells.values()].map((s) => `${s.id}:${s.exitCode}:${s.monitor ? `${s.monitor.events}:${s.monitor.expiresAt}` : ""}`).join(",") +
            "|" +
            (this.host.agent()?.delegatedTasks ?? []).map((t) => `${t.id}:${t.status}:${t.delivered}`).join(",");
        if (tick && seen === this.shellsSeen) return;
        this.shellsSeen = seen;
        const shells = [...this.host.tools.shells.values()].map((s) => ({
            id: s.id,
            command: redact(s.command).slice(0, 300),
            running: s.exitCode === null,
            exitCode: s.exitCode,
            startedAt: s.startedAt,
            ...(s.monitor ? { monitor: { description: redact(s.monitor.description), events: s.monitor.events, expiresAt: s.monitor.expiresAt } } : {}),
        }));
        const same = JSON.stringify(shells) === JSON.stringify(this.host.state().shells);
        if (!same) this.host.setState({ shells });
        this.syncBackground();
        const running = shells.some((s) => s.running);
        if (running && !this.shellTimer) this.shellTimer = setInterval(() => this.syncShells(true), 2000);
        else if (!running && this.shellTimer) {
            clearInterval(this.shellTimer);
            this.shellTimer = undefined;
        }
    }

    /**
     * The session's background work as one list (src/agent/background.ts): kept in the session log, and
     * what's running (or stopped when Cavvy quit, until the agent's told) shown in the Background panel.
     */
    syncBackground() {
        const bg = this.host.tools.background;
        if (!bg || this.host.closed()) return;
        this.host.workChanged();
        const src = { delegated: this.host.agent()?.delegatedTasks, shells: this.host.tools.shells };
        // One that ended on its own is news, in this window or as a notification (the GUI decides which). Not with
        // the agentCli.liveSessions kill switch off: a delegated task's end is a transcript line then, as before.
        const news = bg.sync(src);
        if (this.host.liveSessions()) for (const t of news) this.host.notify({ ...t, label: redact(t.label).slice(0, 300) });
        const tasks = bg.shown(src).map((t) => ({ ...t, label: redact(t.label).slice(0, 300) }));
        if (JSON.stringify(tasks) !== JSON.stringify(this.host.state().backgroundTasks ?? [])) this.host.setState({ backgroundTasks: tasks });
        this.host.endAgentsGone(tasks);
    }

    /** Stop background work from the panel or /tasks stop: these tasks, or every one running. How each went. */
    async stopBackground(ids?: string[], left = !ids): Promise<Record<string, BackgroundStop>> {
        const agent = this.host.agent();
        const stop = async () => {
            if (agent) return agent.stopBackground(ids, left);
            // No agent (no model yet): only its shells can be running.
            const results: Record<string, BackgroundStop> = {};
            for (const id of ids ?? [...this.host.tools.shells.values()].filter((s) => s.exitCode === null).map((s) => s.id)) {
                const sh = this.host.tools.shells.get(id);
                // One that already ended (or whose process is already gone) keeps its own outcome.
                results[id] = !sh ? "unknown" : sh.exitCode !== null || (await sh.kill()) === "gone" ? "ended" : "stopped";
            }
            // And what the user's own commands here left running.
            const ended = left ? await endLeftRunning(this.host.id).catch(() => []) : [];
            if (ended.length) this.host.notice(redact(leftNotice(ended)), "info");
            return results;
        };
        // The user's own stop: no notice when one it stopped ends (but one it couldn't stop ends as it ends).
        const asked = ids ?? (this.host.state().backgroundTasks ?? []).filter((t) => t.status === "running").map((t) => t.id);
        const bg = this.host.tools.background;
        try {
            return bg ? await bg.userStop(asked, stop) : await stop();
        } finally {
            this.syncShells();
        }
    }

    /** The user cleared the finished tasks from the Background panel. */
    clearBackground() {
        this.host.tools.background?.clearEnded();
        this.syncBackground();
    }

    async killShell(shellId: string) {
        const sh = this.host.tools.shells.get(shellId);
        if (!sh) throw new Error(`No background shell ${shellId}`);
        // Not one that already ended: it keeps its own outcome.
        if (sh.exitCode === null) this.host.tools.background?.stoppedByUser([shellId]);
        // The agent may be counting on it to wake it: it hears it was stopped with the next message.
        if (sh.monitor && sh.exitCode === null) this.host.agent()?.addReminder(stoppedMonitorNote(sh));
        await sh.kill();
        this.syncShells();
    }

    settled(monitors: boolean): boolean {
        if ([...this.host.tools.shells.values()].some((s) => s.exitCode === null && (monitors || !s.monitor))) return false;
        // What an agent CLI runs in the background (Claude Code's sub-agents, shells, monitors): closing the session would stop it.
        if ((this.host.agent()?.backgroundTasks() ?? []).some((t) => t.status === "running" && (monitors || t.kind !== "monitor"))) return false;
        // One that ended with its report still to be told doesn't count: the session's log keeps that (Session.heldReports).
        return !this.delegating;
    }

    /** Tasks it delegated are running, whether or not a turn is. */
    get delegating(): boolean {
        return (this.host.agent()?.delegatedTasks ?? []).some((t) => t.status === "running");
    }

    dispose() {
        this.unsubscribe?.();
        if (this.shellTimer) clearInterval(this.shellTimer);
    }

    killAllShells() {
        return killAllShells({ state: this.host.tools });
    }
}
