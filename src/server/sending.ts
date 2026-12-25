// What runs once a turn is over: the messages queued meanwhile, events a watch raised, turns an agent CLI started itself.
import type { WakeTurns } from "../agent/wake-turns";
import type { Agent } from "../agent/agent";
import { agentCli } from "../backends/defs";
import { removedAccountNote } from "../providers/accounts";
import { RpcError } from "../util/rpc-error";
import { NO_MODEL, type SessionGoal } from "./session-goal";
import { redact } from "../util/redact";
import { isCommand, type Queued, type MessageQueue } from "./message-queue";
import { getProvider } from "../providers/registry";
import type { AttachedPart } from "../providers/types";
import type { SessionGit } from "./session-git";
import type { SessionModel } from "./session-model";
import type { NoticeData } from "./protocol/timeline";
import type { SessionOp } from "./protocol/session";
import type { SessionSchedules } from "../agent/schedule-host";
import type { ToolState } from "../tools/types";
import type { ModelInfo } from "../providers/types";

/** What it needs of the runtime. */
interface SendingHost {
    readonly wakeTurns: Pick<WakeTurns, "adopting" | "wake">;
    readonly agent?: Pick<Agent, "queueChanged" | "stopUnanswered"> & { readonly model: Pick<ModelInfo, "provider"> };
    readonly busy: boolean;
    checkPdfs(attachments: AttachedPart[] | undefined): void;
    readonly closed: boolean;
    dispatch(text: string, attachments?: AttachedPart[], literal?: boolean, admitted?: { context?: string }): Promise<unknown>;
    draft(text: string, attachments: AttachedPart[], after?: boolean): void;
    readonly git: Pick<SessionGit, "checkCommitting" | "pending">;
    readonly goals: Pick<SessionGoal, "goalPending" | "settleGoal" | "takeAfterStop">;
    readonly idleCompacting: boolean;
    readonly models: Pick<SessionModel, "holdForAccount" | "needsAccount" | "runsHere" | "switching">;
    notice(text: string, level?: "info" | "warn" | "error", data?: NoticeData): void;
    op(o: SessionOp, sent?: SessionOp): void;
    readonly queue: Pick<MessageQueue, "afterStop" | "clear" | "dequeue" | "holdForAccount" | "items" | "moveQueued" | "nextQueued" | "remove" | "sendNow">;
    readonly ready: Promise<void>;
    readonly schedules: Pick<SessionSchedules, "resuming">;
    readonly toolState: Pick<ToolState, "wakes">;
    waits(q: Queued): string | undefined;
    yieldIdleCompaction(): Promise<void>;
}

export class Sending {
    constructor(private readonly host: SendingHost) {}

    /**
     * The turn the user stopped, while it stops: what waits goes on after it as its CLI has it (afterStop), or goes
     * back to the message box all the same (`back`).
     */
    private userStop?: { signal: AbortSignal; back: boolean };

    /** Turns of messages steered in that the stopped turn never took and that go on after it: out once it has stopped (unsteered). */
    private leaving: string[] = [];

    leave(turnId: string) {
        this.leaving.push(turnId);
    }

    leaves(turnId: string): boolean {
        return this.leaving.includes(turnId);
    }

    /** How many messages the queue has sent on (runQueued): whether another took one meanwhile. */
    private queueTaken = 0;

    /** The user stops `signal`'s turn. `back`, or stopped again before it has stopped: nothing goes on, what waits goes back to the message box. */
    stopping(signal: AbortSignal, back = false) {
        this.userStop = { signal, back: back || signal.aborted };
    }

    /** It has stopped. Where its CLI didn't answer in time it may still be at it, so nothing that waits goes to it. */
    stopped(agent: Pick<Agent, "stopUnanswered">) {
        if (agent.stopUnanswered && this.userStop) this.userStop.back = true;
    }

    /**
     * What the messages waiting do once `signal`'s turn has stopped: as the session's CLI does in its own app
     * (CliCapabilities.afterStop), when the user stopped it. Undefined: they go back to the message box.
     */
    afterStop(signal: AbortSignal | undefined) {
        return signal !== undefined && signal === this.userStop?.signal ? agentCli(this.host.agent?.model.provider ?? "")?.caps.afterStop : undefined;
    }

    /** After a turn, a `!command` or a compaction (`signal`: its own): the next message sent meanwhile; after a stop, what afterStop says. */
    async runQueued(aborted: boolean, signal?: AbortSignal): Promise<void> {
        if (this.host.closed) return;
        if (aborted) {
            const rule = this.userStop?.back ? undefined : this.afterStop(signal);
            this.userStop = undefined;
            for (const turnId of this.leaving.splice(0)) this.host.op({ op: "turn.remove", turnId });
            if (!rule) this.returnQueued();
            this.host.queue.afterStop(rule === "together");
            await this.host.goals.settleGoal(true);
            // The /goal clear or pause that stopped the turn: now the CLI gets it.
            const after = this.host.goals.takeAfterStop();
            if (after) await this.host.dispatch(after).catch((e) => this.host.notice(redact((e as Error).message), "error"));
            if (!rule || !this.nextQueued()) {
                // A turn its agent CLI started by itself runs whatever the user stopped: it's taken now.
                if (this.host.wakeTurns.adopting) this.host.wakeTurns.wake();
                return;
            }
            // Something sent meanwhile runs: what waits goes after it.
            if (this.host.busy || this.host.closed) return;
            // What the user sent goes on, and so do the events a watch held at the stop.
            this.host.toolState.wakes?.resume();
        }
        const next = this.nextQueued();
        // Nothing the user sent is waiting: the goal decides whether another turn starts; then events a watch raised meanwhile can have theirs.
        if (!next) {
            await this.host.goals.settleGoal(false);
            if (this.host.wakeTurns.adopting) return this.host.wakeTurns.wake();
            return this.host.toolState.wakes?.poke();
        }
        // The session's CLI account was removed meanwhile (#410): it waits for one, with what's behind it.
        const gone = this.host.models.runsHere(next) ? undefined : this.host.models.needsAccount();
        if (gone) {
            this.host.models.holdForAccount(gone);
            return this.host.goals.settleGoal(false);
        }
        // No model any more (its only key was removed): what waits goes back to the message box, as nothing can take it.
        if (!this.host.agent && !isCommand(next)) {
            await this.host.ready.catch(() => undefined);
            if (this.host.closed || this.host.busy) return;
            if (!this.host.agent) {
                this.returnQueued();
                this.host.notice(NO_MODEL, "error");
                return this.host.goals.settleGoal(false);
            }
        }
        this.host.queue.remove([next]);
        const taken = ++this.queueTaken;
        await this.host.dispatch(next.text, next.attachments, next.literal, next.admitted).catch((e) => this.host.notice(redact((e as Error).message), "error"));
        // A command that started no turn (/schedules, a /compact that couldn't run): what's behind it goes on, unless
        // something has taken one since (a turn's or a compaction's end): that goes on itself.
        if (isCommand(next) && taken === this.queueTaken && !this.host.busy && this.nextQueued()) return this.runQueued(false);
        // Something that failed before it could hand on to the queue.
        await this.host.goals.settleGoal(false);
    }

    /** After an interrupt, unsent messages go back to the input box instead of running. */
    returnQueued() {
        if (!this.host.queue.items.length) return;
        const text = this.host.queue.items.map((q) => q.text).filter((t) => t.trim()).join("\n\n");
        this.host.draft(text, this.host.queue.items.flatMap((q) => q.attachments ?? []));
        this.host.queue.clear();
    }

    nextQueued(): Queued | undefined {
        return this.host.queue.nextQueued();
    }

    /**
     * "Send now": a queued message steers the running turn instead of waiting
     * for its end; one held since a restart runs now (or, while a turn runs,
     * steers it or waits for it). False when it isn't in the queue any more.
     */
    sendQueuedNow(queueId: number): { sent: boolean; started?: boolean } | Promise<{ sent: boolean; started?: boolean }> {
        // After a model switch, as send() waits for one.
        if (this.host.models.switching) return this.host.models.switching.catch(() => undefined).then(() => this.sendQueuedNow(queueId));
        const q = this.host.queue.items.find((x) => x.id === queueId);
        if (!q) return { sent: false };
        if (!this.host.busy) {
            // What send() checks, before it leaves the queue: a refused one stays there.
            this.host.git.checkCommitting();
            if (this.host.closed) throw new Error("This session was closed.");
            this.host.checkPdfs(q.attachments);
            // The session's CLI account was removed (#410): it stays, held for one, and the user is told why.
            const gone = this.host.models.runsHere(q) ? undefined : this.host.models.needsAccount();
            if (gone) {
                // One held since a restart too: the user sent it, so it goes once they pick an account.
                this.host.queue.holdForAccount(gone.provider, undefined, q);
                throw new RpcError(removedAccountNote(getProvider(gone.provider)?.name ?? gone.provider, gone.id), "account_removed");
            }
            this.host.queue.remove([q]);
            void this.host.dispatch(q.text, q.attachments, q.literal, q.admitted).catch((e) => this.host.notice(redact((e as Error).message), "error"));
            return { sent: true, started: true };
        }
        const why = this.host.waits(q);
        if (why) {
            if (!q.held) throw new RpcError(why, "not_steerable");
            this.host.queue.sendNow(q, false);
            return { sent: true };
        }
        this.host.queue.sendNow(q, true);
        this.host.agent?.queueChanged();
        return { sent: true };
    }

    moveQueued(queueId: number, to: number): boolean {
        return this.host.queue.moveQueued(queueId, to);
    }

    dequeue(queueId: number): Queued | undefined {
        return this.host.queue.dequeue(queueId);
    }
}
