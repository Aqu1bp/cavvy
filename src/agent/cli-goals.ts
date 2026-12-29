// A CLI owns its goal, including its pause, resume and completion. The
// session owns which CLI can take the next command and what it can show.
import { agentCli, baseCli } from "../backends/defs";
import { getProvider } from "../providers/registry";
import type { ModelInfo } from "../providers/types";
import { redact } from "../util/redact";
import type { Agent } from "./agent";
import { type GoalController, loopGoalDropped, type NativeGoal, nativeGoalBack, nativeGoalEnd, nativeGoalLeft, nativeGoals, nativeGoalStatus, nativeGoalView, parseGoalCommand } from "./goal";
import type { Session } from "./session";

interface Host {
    session: Session;
    model?: ModelInfo;
    agent?: Agent;
    goal?: GoalController;
    busy: boolean;
}

interface View {
    changed(): void;
    notice(text: string, level: "info" | "warn", ended?: boolean): void;
    invalid(text: string): void;
    interrupt(): void;
    stopHint: string;
}

interface Away {
    thread?: string;
    account: string;
    paused?: NativeGoal;
}

export class CliGoals {
    private current?: NativeGoal;
    private afterStop?: string;
    // Named instances can have independent pauses in flight. The entry
    // itself identifies this particular switch away from the provider.
    private away = new Map<string, Away>();

    constructor(private host: Host, private view: View) {}

    get active() { return this.current; }
    get enabled() { return nativeGoals(this.host.model?.provider); }

    state() {
        return this.current && nativeGoalView(this.current, this.host.busy);
    }

    reset() {
        this.current = this.afterStop = undefined;
        this.away.clear();
    }

    private say(text: string, level: "info" | "warn" = "info", ended = false) {
        this.host.session.recordNotice(level, text);
        this.view.notice(text, level, ended);
    }

    /** A named configuration is a different provider even though its
     * backend reports the same CLI name. */
    private named(provider: string, goal: NativeGoal): NativeGoal {
        return provider === goal.provider ? goal : { ...goal, by: getProvider(provider)?.name ?? provider };
    }

    report(goal: NativeGoal | null) {
        const provider = this.host.model?.provider;
        if (!provider || !nativeGoals(provider) || (goal && goal.provider !== baseCli(provider))) return;
        const end = goal && nativeGoalEnd(goal);
        // Codex can report an already completed goal on each subsequent turn.
        if (goal && end && this.current?.condition === goal.condition) this.say(end, goal.status === "failed" ? "warn" : "info", true);
        this.current = goal && !end ? this.named(provider, goal) : undefined;
        this.view.changed();
    }

    /** When a CLI gets /goal, the local loop must stop, including on reopen. */
    dropLoop(): boolean {
        const provider = this.host.model?.provider;
        if (!provider || !nativeGoals(provider)) return false;
        const dropped = this.host.goal?.clear();
        if (dropped) this.say(loopGoalDropped(dropped, provider, getProvider(provider)?.name));
        return !!dropped;
    }

    private sameThread(provider: string, left: Away): boolean {
        const session = this.host.session;
        const thread = session.backends.get(provider)?.id;
        return left.thread === thread && (thread !== undefined || left.account === session.accountId(provider));
    }

    /** Two accounts can share a native thread. Keep its goal only in that case. */
    accountChanged(cli: string, continued: boolean) {
        for (const [provider, left] of this.away) {
            if (baseCli(provider) === cli && !this.sameThread(provider, left)) this.away.delete(provider);
        }
        if (baseCli(this.host.model?.provider) === cli && !continued) {
            this.afterStop = undefined;
            if (this.current) this.report(null);
        }
    }

    /** Called after choosing the model, before retargeting the agent. Its
     * background tasks keep running. Don't delay the new model for the pause. */
    async switched() {
        const { agent, model, session } = this.host;
        this.dropLoop();
        if (!model) return;
        const from = agent?.model.provider, to = model.provider;
        if (from === to) return;
        const had = this.current;
        const back = this.away.get(to);
        this.away.delete(to);
        this.current = back && this.sameThread(to, back) ? back.paused : undefined;
        this.afterStop = undefined;
        if (had || this.current) this.view.changed();
        if (this.current) this.say(nativeGoalBack(this.current));
        if (!agent || !from || !nativeGoals(from)) return;

        const left: Away = {
            thread: session.backends.get(from)?.id,
            account: session.accountId(from),
            paused: had?.status === "paused" ? had : undefined,
        };
        this.away.set(from, left);
        const waiting = () => this.away.get(from) === left && this.host.session === session && !session.isReleased && this.sameThread(from, left);
        let paused: NativeGoal | undefined;
        try {
            paused = await agent.pauseNativeGoal(from);
        } catch (e) {
            if (!waiting()) return;
            const name = getProvider(from)?.name ?? from;
            this.say(`Couldn't pause ${name}'s goal (${redact((e as Error).message)}). ${name} may go on with it by itself; its turns aren't taken up while this session is on another model.`, "warn");
        }
        if (!waiting()) return;
        if (paused && paused.provider === baseCli(from) && paused.status === "paused") {
            const background = agent.backgroundTasks().filter((t) => t.provider === from && t.status === "running").length;
            left.paused = this.named(from, paused);
            this.say(nativeGoalLeft(left.paused, background));
        }
        if (!left.paused) this.away.delete(from);
    }

    /** False hands the command to the CLI as a normal turn. A stop has
     * to finish before we can send the clear or pause that caused it. */
    command(text: string, args: string): boolean {
        const c = parseGoalCommand(args);
        if (c.kind === "invalid") this.view.invalid(c.message);
        else if ((c.kind === "pause" || c.kind === "resume") && agentCli(this.host.model?.provider ?? "")?.caps.goal?.canPause === false) {
            this.view.notice(c.kind === "pause" ? `Claude Code's goals don't pause: ${this.view.stopHint} (it carries on with your next message), or /goal clear.` : "Claude Code carries on with the goal when you send a message.", "info");
        } else if (!this.host.busy) return false;
        else if (c.kind === "status") this.view.notice(nativeGoalStatus(this.current, true), "info");
        else if (c.kind === "clear" || c.kind === "pause") {
            this.afterStop = text;
            this.view.interrupt();
        } else return false;
        return true;
    }

    takeAfterStop() {
        const next = this.afterStop;
        this.afterStop = undefined;
        return next;
    }
}
