// The session's goal, whether Cavvy or the agent CLI runs it.
import type { Agent, TurnEndReason } from "../agent/agent";
import { canAnswerOneOff, GoalController, goalClearedNotice, nativeGoals, nativeGoalStatus, nativeGoalView, parseGoalCommand, queuedGoalSet, sessionTokens } from "../agent/goal";
import { SessionNativeGoal } from "../agent/native-goal";
import type { Session } from "../agent/session";
import { baseCli } from "../backends/defs";
import type { AttachedPart, ModelInfo } from "../providers/types";
import { redact } from "../util/redact";
import type { MessageQueue, Queued } from "./message-queue";
import { RpcError } from "../util/rpc-error";
import type { SessionState } from "./protocol";

export const NO_MODEL = "No model is selected. Add an API key in Settings → Providers, then pick a model.";

interface SessionGoalHost {
    session: Session;
    queue: Pick<MessageQueue, "items" | "remove">;
    agent(): Pick<Agent, "model" | "pauseNativeGoal" | "backgroundTasks"> | undefined;
    model(): ModelInfo | undefined;
    smallModel(): string | undefined;
    ready(): Promise<void>;
    closed(): boolean;
    busy(): boolean;
    idle(): boolean;
    backgroundRunning(): number;
    complete(system: string, prompt: string, signal: AbortSignal): Promise<string>;
    notice(text: string, level?: "info" | "warn" | "error"): void;
    alert(kind: "done" | "error", text: string): void;
    startTurn(prompt: string, opts: { display: string; kind: "command"; goal: true; attachments?: AttachedPart[] }): Promise<unknown>;
    setState(patch: Partial<SessionState>): void;
    setStatus(status: SessionState["status"]): void;
    activity(label: string): void;
    interrupt(opts: { queueBack: true }): void;
    nextQueued(): Queued | undefined;
}

export class SessionGoal {
    readonly goal: GoalController;

    constructor(private readonly host: SessionGoalHost, state: SessionState, resumed: boolean) {
        const { session } = host;
        const say = (message: string, level: "info" | "warn") => {
            this.host.session.recordNotice(level, message);
            this.host.notice(message, level);
        };
        this.native = new SessionNativeGoal({ agent: () => this.host.agent(), say, ended: say, changed: () => this.goalChanged() });
        this.goal = new GoalController({
            session,
            tokens: () => sessionTokens(session),
            canJudge: () => this.helperAnswers(),
            judge: (system, prompt, signal) => this.host.complete(system, prompt, signal),
            backgroundRunning: () => this.host.backgroundRunning(),
            idle: () => this.host.idle(),
            notice: (text, level) => {
                this.host.session.recordNotice(level, text);
                this.host.notice(text, level);
            },
            changed: () => this.goalChanged(),
            alert: (kind, text) => this.host.alert(kind, text.replace(/^[◎✓✗] /, "").split("\n")[0]!),
            startTurn: (prompt, display) => void this.host.startTurn(prompt, { display, kind: "command", goal: true }).catch((e) => this.host.notice(redact((e as Error).message), "error")),
        });
        // A reopened session's goal waits, paused, for the user's next message (or /goal resume).
        if (resumed) this.goal.restore(session.goal);
        state.goal = this.goal.view();
        this.goalLive = true;
    }

    dispose() {
        this.goal.dispose();
    }

    /** A turn ended with something queued; if what was queued starts no turn, the goal goes on from that end (settleGoal). */
    private goalOwed?: { reason: TurnEndReason; from: number; goal: boolean; startedAt: number };
    /** Whether one-off requests (the /goal check) have a model that answers them: not Claude Code or Codex, which run whole turns only. */
    private helperAnswers(): boolean {
        return canAnswerOneOff(this.host.smallModel(), this.host.model()?.provider);
    }

    /** A goal check or retry is coming: the session isn't free for other automatic prompts (scheduled ones). */
    goalPending(): boolean {
        return this.goal.pending();
    }

    /** Set once the constructor is done: before, the state is built, not patched. */
    private goalLive = false;

    /** The sidebar says Working between a goal's turns (a check, a retry), not Done. */
    private goalShowsRunning = false;

    /** Claude Code's or Codex's own goal. */
    readonly native: SessionNativeGoal;
    /** After the running turn has been stopped: the /goal command that stopped it (clear, pause), sent to the CLI then. */
    private afterStop?: string;

    get showingRunning() {
        return this.goalShowsRunning;
    }

    defer(end?: { reason: TurnEndReason; from: number; goal: boolean; startedAt: number }) {
        this.goalOwed = end;
    }

    takeAfterStop() {
        const command = this.afterStop;
        this.afterStop = undefined;
        return command;
    }

    /** /goal goes to the session's agent CLI (Claude Code, Codex) rather than the loop here. */
    nativeGoals(): boolean {
        return nativeGoals(this.host.agent()?.model.provider ?? this.host.model()?.provider);
    }

    private goalView() {
        return this.goal.view() ?? (this.native.current ? nativeGoalView(this.native.current, this.host.busy()) : undefined);
    }

    goalChanged() {
        if (this.host.closed() || !this.goalLive) return;
        const view = this.goalView();
        this.host.setState({ goal: view });
        if (this.host.busy()) {
            this.goalShowsRunning = false;
            return;
        }
        const label = view?.state === "checking" ? "Checking the goal" : view?.state === "waiting" ? (view.retryAt ? "Retrying after an error" : "Waiting for background tasks") : undefined;
        if (label && this.goal.pending()) {
            this.goalShowsRunning = true;
            this.host.activity(label);
            this.host.setStatus("running");
        } else if (this.goalShowsRunning && !this.goal.pending()) {
            this.goalShowsRunning = false;
            this.host.setState({ activity: undefined });
            this.host.setStatus("idle");
        }
    }

    /**
     * /goal on Claude Code or Codex: their own goals. What needs no turn is answered here (the goal as last
     * reported while one runs; Claude Code has no pause); a clear or pause mid-turn stops the turn and is sent
     * after; the rest goes to the CLI as a turn. False: it's sent as it is.
     */
    nativeGoalCommand(text: string, args: string): boolean {
        const c = parseGoalCommand(args);
        if (c.kind === "invalid") throw new RpcError(c.message, "invalid");
        const claude = baseCli(this.native.current?.provider) === "claude-code" || baseCli(this.host.agent()?.model.provider ?? this.host.model()?.provider) === "claude-code";
        if (claude && (c.kind === "pause" || c.kind === "resume")) {
            this.host.notice(c.kind === "pause" ? "Claude Code's goals don't pause: stop the turn (it carries on with your next message), or /goal clear." : "Claude Code carries on with the goal when you send a message.");
            return true;
        }
        if (!this.host.busy()) return false;
        if (c.kind === "status") {
            this.host.notice(nativeGoalStatus(this.native.current, true));
            return true;
        }
        if (c.kind === "clear" || c.kind === "pause") {
            this.afterStop = text;
            this.host.interrupt({ queueBack: true });
            return true;
        }
        return false;
    }

    /** /goal: answered at once, even while a turn runs (it isn't queued). */
    async goalCommand(args: string, attachments?: AttachedPart[]) {
        const c = parseGoalCommand(args);
        if (c.kind !== "set" && attachments?.length) throw new RpcError("Only /goal <condition> takes attachments.");
        switch (c.kind) {
            case "invalid":
                throw new RpcError(c.message, "invalid");
            case "status": {
                const v = this.goal.view();
                const last = this.goal.last;
                if (v) return this.host.notice(`◎ Goal (${v.state}): ${v.condition}${v.lastReason ? `\nLast check: ${v.lastReason}` : ""}`);
                if (last && last.result !== "cleared") return this.host.notice(`${last.result === "met" ? "✓ Last goal achieved" : "✗ Last goal judged impossible"}: ${last.condition}`);
                return this.host.notice("No goal set. /goal <condition> keeps working, turn after turn, until the condition holds.");
            }
            case "clear": {
                const was = this.goal.clear();
                // A new goal sent mid-turn waits in the queue: cleared with it, not set after.
                const dropped = this.host.queue.items.filter((q) => !q.literal && queuedGoalSet(q.text) !== undefined);
                if (dropped.length) {
                    this.host.queue.remove(dropped);
                }
                return this.host.notice(goalClearedNotice(was, dropped.map((q) => queuedGoalSet(q.text)!)));
            }
            case "pause":
                if (!this.goal.active) return this.host.notice("No goal set");
                this.goal.pause("Paused with /goal pause. /goal resume continues it.");
                return;
            case "resume":
                if (!this.goal.active) return this.host.notice("No goal set. /goal <condition> sets one.");
                this.goal.resume();
                return;
            case "set": {
                if (!this.host.agent()) await this.host.ready().catch(() => undefined);
                if (!this.host.agent()) throw new RpcError(NO_MODEL);
                const { prompt, display } = this.goal.set(c.condition);
                if (!this.helperAnswers()) this.host.notice(`No model besides ${this.host.model()?.name ?? "this one"} can check the goal, so it reports for itself each turn. Set a small model on another provider in Settings for an independent check.`);
                void this.host.startTurn(prompt, { display, kind: "command", attachments, goal: true }).catch((e) => this.host.notice(redact((e as Error).message), "error"));
                return;
            }
        }
    }

    /** The queue ran dry without starting a turn: the goal goes on from the turn that ended before it (or pauses, if it was stopped). */
    async settleGoal(aborted: boolean) {
        const owed = this.goalOwed;
        if (!owed || this.host.busy() || (this.host.nextQueued() && !aborted) || this.host.closed()) return;
        this.goalOwed = undefined;
        if (aborted) return this.goal.afterTurn("aborted", owed.from, owed.goal);
        await this.goal.afterTurn(owed.reason, owed.from, owed.goal, owed.startedAt);
    }
}
