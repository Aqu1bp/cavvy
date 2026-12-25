// /goal in the terminal: Cavvy's own (GoalController), and the ones Claude Code and Codex keep themselves.
import { formatDuration, SPINNER_FRAMES } from "./components";
import { baseCli } from "../backends/defs";
import { plainText, type Draft } from "./editor";
import { wrapLine, theme, truncate } from "./ansi";
import { SessionNativeGoal } from "../agent/native-goal";
import { Session } from "../agent/session";
import { GoalController, backgroundWork, canAnswerOneOff, loopGoalDropped, nativeGoalStatus, nativeGoalView, nativeGoals, parseGoalCommand, queuedGoalSet, sentence, sessionTokens } from "../agent/goal";
import type { Agent } from "../agent/agent";
import type { OneShot } from "../agent/one-shot";
import type { Composer } from "./composer";
import type { Keyboard } from "./keyboard";
import type { ModelInfo, UserContent } from "../providers/types";
import type { Notifier } from "./notify";
import type { PromptQueue } from "./queue";
import type { Screen } from "./screen";
import type { Settings } from "../config/settings";
import type { Wake } from "../agent/wakes";
import type { BackendWake } from "../backends/types";
import type { ToolState } from "../tools/types";

/** What it needs of the app. */
interface TuiGoalsHost {
    readonly agent?: Agent;
    readonly busy: boolean;
    readonly oneShot: Pick<OneShot, "complete">;
    readonly composer: Pick<Composer, "pendingSubmit">;
    readonly frame: number;
    interrupt(): void;
    readonly keyboard: Pick<Keyboard, "keys">;
    readonly model?: Pick<ModelInfo, "provider">;
    notice(msg: string, level?: "info" | "warn" | "error"): void;
    readonly notifier: Pick<Notifier, "notify">;
    readonly queue: Pick<PromptQueue, "queueUpdated" | "queued" | "take">;
    renderLive(): void;
    readonly screen: Pick<Screen, "print">;
    readonly session: Session;
    readonly settings: Pick<Settings, "smallModel">;
    startTicker(): void;
    startTurn(text: string, opts?: { display?: string; kind?: "prompt" | "command" | "wake"; draft?: Draft; extra?: UserContent[]; mentionsIn?: string; wakes?: Wake[]; goal?: boolean; adopt?: BackendWake }): Promise<unknown>;
    stopTicker(): void;
    readonly toolState: Pick<ToolState, "shells">;
}

export class TuiGoals {
    constructor(private readonly host: TuiGoalsHost) {
        this.native = this.nativeGoal();
    }

    /** The session's /goal (src/agent/goal.ts); a new one with each session. */
    goal?: GoalController;

    private goalSession?: Session;

    /** A controller for the current session's /goal; a resumed session's goal comes back paused. */
    bindGoal() {
        if (this.goalSession === this.host.session) return;
        this.goal?.dispose();
        this.goalSession = this.host.session;
        // A CLI's own goal was the last session's: this one's comes with its next turn. So was one it left paused.
        this.native = this.nativeGoal();
        const session = this.host.session;
        this.goal = new GoalController({
            session,
            tokens: () => sessionTokens(session),
            canJudge: () => this.helperAnswers(),
            judge: (system, prompt, signal) => this.host.oneShot.complete(system, prompt, signal),
            backgroundRunning: () => backgroundWork(this.host.agent?.delegatedTasks, this.host.toolState.shells),
            idle: () => !this.host.busy && !this.host.queue.queued.length && !this.host.composer.pendingSubmit && this.host.session === session,
            notice: (text, level) => {
                session.recordNotice(level, text);
                if (text.startsWith("✓")) this.host.screen.print((cols) => text.split("\n").flatMap((line) => wrapLine(line, cols - 6)).map((l, i) => (i === 0 ? `  ⎿  ${theme.success(l)}` : `     ${theme.muted(l)}`)));
                else this.host.notice(text, level);
            },
            changed: () => this.goalChanged(),
            alert: (kind, _text, elapsed) => void this.host.notifier.notify(kind, elapsed),
            startTurn: (prompt, display) => void this.host.startTurn(prompt, { display, kind: "command", goal: true }),
        });
        if (session.goal) {
            this.goal.restore(session.goal);
            if (!this.dropLoopGoal()) this.host.notice(`◎ Goal restored: ${sentence(truncate(session.goal.condition.replace(/\s+/g, " "), 200))} It continues after your next message, or /goal resume.`);
        }
    }

    /** Claude Code and Codex keep goals of their own (and get /goal): the loop's goal doesn't go on with them. True if one was dropped. */
    dropLoopGoal(): boolean {
        const provider = this.host.model?.provider;
        if (!nativeGoals(provider)) return false;
        const dropped = this.goal?.clear();
        const said = dropped && loopGoalDropped(dropped, provider!);
        if (said) {
            this.host.session.recordNotice("info", said);
            this.host.notice(said);
        }
        return Boolean(dropped);
    }

    /** Whether one-off requests (titles, the /goal check) have a model that answers them: not Claude Code or Codex, which run whole turns only. */
    helperAnswers(): boolean {
        return canAnswerOneOff(this.host.settings.smallModel, this.host.model?.provider);
    }

    /** A goal check or retry is coming: the session isn't free for other automatic prompts (scheduled ones). */
    goalPending(): boolean {
        return this.goal?.pending() ?? false;
    }

    /** /goal clear: a /goal <condition> sent mid-turn, still waiting in the queue, goes too. Their conditions. */
    dropQueuedGoals(): string[] {
        const goal = (d: Draft) => queuedGoalSet(plainText(d.text));
        const dropped = this.host.queue.take((d) => goal(d) !== undefined);
        if (!dropped.length) return [];
        this.host.queue.queueUpdated();
        return dropped.map((d) => goal(d)!);
    }

    /** Claude Code's or Codex's own goal; a new one with each session. */
    native: SessionNativeGoal;

    private nativeGoal(): SessionNativeGoal {
        const say = (message: string, level: "info" | "warn") => {
            this.host.session.recordNotice(level, message);
            this.host.notice(message, level);
        };
        const ended = (message: string, level: "info" | "warn") => {
            this.host.session.recordNotice(level, message);
            const colored = level === "warn" ? theme.warning : theme.success;
            this.host.screen.print((cols) => ["", ...message.split("\n").flatMap((line, i) => wrapLine(line, cols - 6).map((l, j) => (i === 0 && j === 0 ? `  ⎿  ${colored(l)}` : `     ${theme.muted(l)}`)))]);
        };
        return new SessionNativeGoal({ agent: () => this.host.agent, say, ended, changed: () => this.host.renderLive() });
    }

    /** After the running turn has been stopped: the /goal command that stopped it (clear, pause), sent to the CLI then. */
    afterStop?: string;

    /** /goal goes to the session's agent CLI (Claude Code, Codex) rather than the loop here. */
    nativeGoals(): boolean {
        return nativeGoals(this.host.model?.provider);
    }

    /**
     * /goal on Claude Code or Codex: what needs no turn is answered here, a clear or pause mid-turn stops the
     * turn and is sent after. False: it's sent to the CLI as it is (queued while a turn runs).
     */
    nativeGoalCommand(text: string, args: string): boolean {
        const c = parseGoalCommand(args);
        if (c.kind === "invalid") {
            this.host.notice(c.message, "error");
            return true;
        }
        if (baseCli(this.host.model?.provider) === "claude-code" && (c.kind === "pause" || c.kind === "resume")) {
            this.host.notice(c.kind === "pause" ? "Claude Code's goals don't pause: press esc to stop the turn (it carries on with your next message), or /goal clear." : "Claude Code carries on with the goal when you send a message.");
            return true;
        }
        if (!this.host.busy) return false;
        if (c.kind === "status") {
            this.host.notice(nativeGoalStatus(this.native.current, true));
            return true;
        }
        if (c.kind === "clear" || c.kind === "pause") {
            this.afterStop = text;
            this.host.interrupt();
            return true;
        }
        return false;
    }

    private goalChanged() {
        // A check or a wait has a spinner and a clock of its own while no turn runs.
        if (this.goal?.pending() && !this.host.busy) this.host.startTicker();
        else if (!this.host.busy) this.host.stopTicker();
        this.host.renderLive();
    }

    /** The line under the output while a goal is set. */
    goalLine(cols: number): string | undefined {
        const v = this.goal?.view() ?? (this.native.current ? nativeGoalView(this.native.current, this.host.busy) : undefined);
        if (!v) return undefined;
        if (v.judge === "native") {
            const turns = v.turns ? ` · ${v.turns} check${v.turns === 1 ? "" : "s"}` : "";
            if (v.state === "paused") return truncate(`${theme.muted(`◎ /goal (${v.by})`)} ${theme.subtle(`· ${v.note ?? "paused"} · /goal clear removes it`)}`, cols - 1);
            return truncate(`${theme.accent(`◎ /goal active (${v.by})`)} ${theme.muted(`· ${formatDuration(Date.now() - v.since)}${turns}`)}`, cols - 1);
        }
        const clock = formatDuration(Date.now() - v.since);
        const turns = v.turns ? ` · ${v.turns} check${v.turns === 1 ? "" : "s"}` : "";
        if (v.state === "paused") return truncate(`${theme.muted("◎ /goal paused")} ${theme.subtle(`· send a message or /goal resume to continue · /goal clear removes it`)}`, cols - 1);
        if (v.state === "checking" || v.state === "waiting") {
            const glyph = SPINNER_FRAMES[this.host.frame % SPINNER_FRAMES.length]!;
            const what = v.state === "checking" ? "Checking the goal…" : v.retryAt ? `Retrying in ${formatDuration(Math.max(0, v.retryAt - Date.now()))}` : "Waiting for background tasks before checking the goal";
            return truncate(`${theme.accent(glyph)} ${theme.accent(what)} ${theme.muted(`(${clock}${turns} · ${(this.host.keyboard.keys.label("chat:cancel") ?? "esc").replace(/^escape$/, "esc")} to pause)`)}`, cols - 1);
        }
        return truncate(`${theme.accent("◎ /goal active")} ${theme.muted(`· ${clock}${turns}`)}`, cols - 1);
    }
}
