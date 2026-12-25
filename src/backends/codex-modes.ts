// The policy each turn runs under and what to stop when the mode changes.

import { liveDebug } from "./live/debug";
import { stopTiming } from "./cli";
import { codexPolicyKey } from "./codex-policy";
import { STRICTNESS, type PermissionMode } from "../permissions/modes";
import type { Rpc } from "./codex-rpc";
import type { BackendTurn, SessionHost } from "./types";
import type { CodexAgents } from "./codex-agents";
import type { CodexPlans } from "./codex-plans";

/** Codex's answer to turn/interrupt for a turn that isn't active (not yet, or not any more). */
const NO_ACTIVE_TURN = /no active turn/i;

/** How many times an interrupt refused before its turn was active goes again (sendInterrupt). */
const INTERRUPT_RETRIES = 2;

interface ModesHost {
    readonly aborted: boolean;
    readonly agents: Pick<CodexAgents, "stopStaleSubs" | "subs">;
    readonly cliSession: Pick<SessionHost, "mode">;
    /** Codex was stopped, for this reason. */
    stoppedCodex(why: string): void;
    readonly plans: Pick<CodexPlans, "goal" | "goalGoesOn" | "setGoal">;
    readonly rpc: Pick<Rpc, "request" | "closed"> & { proc: Pick<Rpc["proc"], "kill"> };
    readonly t: Pick<BackendTurn, "readOnly">;
    readonly threadId: string | undefined;
    readonly turnId: string | undefined;
}

export class CodexModes {
    constructor(private readonly host: ModesHost) {}

    /** Turns (of any thread) Codex said started or ended, by thread/turn: the last 128. */
    private turnStates = new Map<string, "active" | "ended">();
    /** Interrupts Codex refused because their turn wasn't active yet, with how many more tries each has (sendInterrupt). */
    private interruptRetries = new Map<string, number>();
    /** The mode the running turn's policy came from. */
    turnMode?: PermissionMode;
    /** The mode of the thread's policy (its start or resume, or the last turn/start): the turns Codex starts itself for the goal run under it. */
    threadMode?: PermissionMode;
    /**
     * The user switched to a stricter mode mid-turn: the turn was interrupted to go on under `mode`. `goal`: the goal
     * was going on then, or about to (Codex may pause it for the interrupt).
     */
    private restart?: { mode: PermissionMode; goal: boolean };
    /** Turns started here (turn/start): never one Codex started on its own, even if it said so before answering. */
    ownTurns = new Set<string>();
    /** Turns that have ended, with how (an adopted one may have ended before it was waited on). */
    completedTurns = new Map<string, { status: string; error?: unknown }>();
    /** The turn being waited on was started by Codex itself (adopted), under the thread's policy. */
    adopted = false;
    /** A turn/start is on its way: a turn that starts meanwhile may be that one (told apart by its answer). */
    starting = false;
    /** The thread's mode when the turn/start on its way was sent: what a turn Codex started meanwhile runs under. */
    startingThreadMode?: PermissionMode;
    /** The main thread's turns running now (turn/started to turn/completed), with the mode of the policy each runs under (undefined: not known yet). */
    running = new Map<string, PermissionMode | undefined>();
    /** Turns Codex started itself that were stopped for the mode: restarted under it when adopted. */
    stoppedForMode = new Set<string>();
    /** The mode of the policy the turn/start on its way asks for. */
    startingMode?: PermissionMode;
    /** Kill timers for turns stopped for the mode: Codex that doesn't stop one is stopped itself, as on a user's stop. */
    private modeKills = new Set<ReturnType<typeof setTimeout>>();
    /** Why Codex was stopped, when it didn't stop a turn for the mode. */
    modeKilled?: string;
    /** The goal was paused in Codex for a mode change, so Codex starts no turns of its own under the old policy: made active again under the new one. */
    private goalPaused = false;

    /**
     * Whether the turn running under `turnMode` (the mode its policy was made from) can't go on under mode `m`.
     * A turn started here restarts for a stricter policy or plan mode (a looser one waits for the next turn); one
     * Codex started itself (adopted) runs under the thread's last policy, so any other restarts it, as nothing
     * else would apply it.
     */
    stale(m: PermissionMode): boolean {
        if (this.turnMode === undefined || !this.differs(m, this.turnMode)) return false;
        return this.adopted || STRICTNESS[m] > STRICTNESS[this.turnMode] || m === "plan";
    }

    /** Of two modes, the one that lets Codex do more by itself (a turn not known to run under either is taken to run under that one). */
    leastStrict(a: PermissionMode | undefined, b: PermissionMode | undefined): PermissionMode | undefined {
        if (a === undefined || b === undefined) return a ?? b;
        return STRICTNESS[a] <= STRICTNESS[b] ? a : b;
    }

    /** Whether modes `a` and `b` make different policies (or one of them is plan mode). */
    differs(a: PermissionMode, b: PermissionMode): boolean {
        const ro = Boolean(this.host.t.readOnly);
        return codexPolicyKey(a, ro) !== codexPolicyKey(b, ro) || (a === "plan") !== (b === "plan");
    }

    /** The turn waited on goes on under `mode`, in another. */
    restartUnder(mode: PermissionMode) {
        this.restart = { mode, goal: this.host.plans.goalGoesOn };
    }

    get goalPausedForMode(): boolean {
        return this.goalPaused;
    }

    /** The goal is active in Codex again, or stays paused for good. */
    goalPauseOver() {
        this.goalPaused = false;
    }

    get restarting(): boolean {
        return Boolean(this.restart);
    }

    /** What the next turn restarts for, once. */
    takeRestart(): { mode: PermissionMode; goal: boolean } | undefined {
        const { restart } = this;
        this.restart = undefined;
        return restart;
    }

    /** Whether Codex's turn `id` was stopped for the mode, asked once: whoever adopts it restarts it. */
    stopTaken(id: string): boolean {
        return this.stoppedForMode.delete(id);
    }

    /**
     * The check before anything goes into the running turn (it's started, adopted, steered, its goal made
     * active): stale for the mode as it is now, it's restarted under it instead (true). Already restarting: true.
     */
    restartIfStale(): boolean {
        if (this.restart) return true;
        if (!this.host.turnId || this.host.aborted || this.completedTurns.has(this.host.turnId)) return false;
        const m = this.host.cliSession.mode();
        if (!this.stale(m)) return false;
        this.restartUnder(m);
        this.interruptForMode(this.host.turnId);
        return true;
    }

    /**
     * The mode changed. Codex's own goal turns run under the thread's last policy, so with the goal active and
     * that policy no longer the mode's, the goal is paused in Codex first (it starts no more turns of its own),
     * Codex's turns running under the old policy are stopped, and the goal goes on in a turn started under the
     * mode, made active once that has started. The turn waited on restarts if it's stale.
     */
    modeChanged(_m: PermissionMode) {
        if (this.host.aborted) return;
        const m = this.host.cliSession.mode();
        if (this.host.plans.goal?.status === "active" && !this.goalPausedForMode && this.host.threadId && this.threadMode !== undefined && this.differs(m, this.threadMode)) {
            this.goalPaused = true;
            void this.host.rpc.request("thread/goal/set", { threadId: this.host.threadId, status: "paused" }).then((r) => this.host.plans.setGoal(r?.goal), () => {});
        }
        this.restartIfStale();
        this.stopStale();
        this.host.agents.stopStaleSubs();
    }

    /**
     * Stop Codex's own turns running under a policy other than the mode's. One that started while a turn/start was
     * on its way is taken for Codex's (under the thread's policy then) until the answer says; if it was that one,
     * it's restarted under the mode (settleStarted).
     */
    stopStale() {
        if (this.host.aborted) return;
        const m = this.host.cliSession.mode();
        for (const [id, known] of this.running) {
            const mode = known ?? (this.starting ? this.leastStrict(this.startingThreadMode, this.startingMode) : undefined);
            if (this.ownTurns.has(id) || mode === undefined || this.stoppedForMode.has(id) || this.completedTurns.has(id) || !this.differs(m, mode)) continue;
            this.stoppedForMode.add(id);
            this.interruptForMode(id);
        }
    }

    /** The turn/start's answer: of the turns that started meanwhile, `own` was it (under `mode`); the rest were Codex's, under the thread's policy then. */
    settleStarted(own: string | undefined, mode?: PermissionMode) {
        this.starting = false;
        for (const [id, m] of this.running) if (m === undefined) this.running.set(id, id === own ? mode : this.startingThreadMode);
        // Stopped while it was taken for one of Codex's: it was this one, so it's restarted under the mode.
        if (own && this.stoppedForMode.delete(own)) {
            this.restart = { mode: this.restart?.mode ?? this.host.cliSession.mode(), goal: this.restart?.goal || this.host.plans.goalGoesOn };
        }
        this.stopStale();
    }

    /**
     * Stop a turn for the mode. It answers with turn/completed; one that's still running after the grace a user's
     * stop gets means Codex didn't stop it (the request failed, or it ignored it), so Codex is stopped instead:
     * nothing goes on under the old policy.
     */
    interruptForMode(turnId: string, sub?: string) {
        const thread = sub ?? this.host.threadId;
        if (thread) void this.sendInterrupt(thread, turnId);
        const timer = setTimeout(() => {
            this.modeKills.delete(timer);
            // The user's stop has its own deadline for the main thread's turn, not for a sub-agent's.
            if (sub ? this.host.agents.subs.get(sub)?.turnId !== turnId : this.host.aborted || this.completedTurns.has(turnId)) return;
            this.modeKilled = "Codex didn't stop a turn running under the permission mode from before, so Codex was stopped. Send your message again to go on under the new mode.";
            this.host.stoppedCodex(this.modeKilled);
            void this.host.rpc.proc.kill();
        }, stopTiming.interruptMs);
        this.modeKills.add(timer);
    }

    /** Codex's turns stopped for the mode, still running: waited for (briefly) before a turn is started beside them. */
    async stoppedEnded() {
        const deadline = Date.now() + 5000;
        while (!this.host.aborted && [...this.stoppedForMode].some((id) => this.running.has(id)) && Date.now() < deadline) await Bun.sleep(10);
    }

    /** Stop the running turn: the main thread's, or one sub-agent's. */
    interrupt(sub?: { thread: string; turnId?: string }) {
        const [threadId, turnId] = sub ? [sub.thread, sub.turnId] : [this.host.threadId, this.host.turnId];
        if (threadId && turnId) void this.sendInterrupt(threadId, turnId);
    }

    /**
     * turn/interrupt for a turn. Codex answers turn/start a few ms before the turn is active, and says "no active turn
     * to interrupt" in between (seen with 0.163, #439): that turn's interrupt goes again as its turn/started comes (at
     * once if it came meanwhile), at most INTERRUPT_RETRIES times, and never for one that has ended. Never fails.
     */
    async sendInterrupt(threadId: string, turnId: string): Promise<void> {
        const key = `${threadId}/${turnId}`;
        try {
            await this.host.rpc.request("turn/interrupt", { threadId, turnId });
            this.interruptRetries.delete(key);
        } catch (e) {
            if (!NO_ACTIVE_TURN.test((e as Error)?.message ?? "") || this.turnStates.get(key) === "ended" || this.host.rpc.closed) return void this.interruptRetries.delete(key);
            const left = this.interruptRetries.get(key) ?? INTERRUPT_RETRIES;
            if (left <= 0) return void this.interruptRetries.delete(key);
            this.interruptRetries.set(key, left - 1);
            liveDebug("codex", "interrupt before the turn was active: again once it is", { thread: threadId, turn: turnId, started: this.turnStates.get(key) === "active" });
            // Started meanwhile (its turn/started overtook the answer): again now.
            if (this.turnStates.get(key) === "active") await this.sendInterrupt(threadId, turnId);
        }
    }

    /** Codex said a turn started or ended (any thread's): an interrupt it refused before the turn was active goes again now. */
    turnState(threadId: string | undefined, turnId: unknown, state: "active" | "ended") {
        if (!threadId || typeof turnId !== "string") return;
        const key = `${threadId}/${turnId}`;
        this.turnStates.delete(key);
        this.turnStates.set(key, state);
        if (this.turnStates.size > 128) this.turnStates.delete(this.turnStates.keys().next().value!);
        if (state === "ended") return void this.interruptRetries.delete(key);
        if (this.interruptRetries.has(key)) void this.sendInterrupt(threadId, turnId);
    }

    begin(mode: PermissionMode) {
        this.starting = true;
        this.startingThreadMode = this.threadMode;
        this.startingMode = mode;
    }

    started(id: string) {
        // Codex's own runs under the thread's policy; while a turn/start is on its way, it may be that one
        // (known by its answer). One under a policy other than the mode's is stopped at once, before it
        // does anything (not when it's adopted), and the goal goes on under the mode.
        this.running.set(id, this.starting ? undefined : this.threadMode);
        this.stopStale();
    }

    adopt(id: string) {
        this.turnMode = this.running.get(id) ?? this.threadMode;
        this.adopted = true;
    }

    completed(id: string, status: string, error?: unknown) {
        this.running.delete(id);
        this.completedTurns.set(id, { status, ...(status === "failed" ? { error } : {}) });
    }

    subMode() {
        return this.starting ? this.leastStrict(this.threadMode, this.startingMode) : this.threadMode;
    }

    close() {
        for (const timer of this.modeKills) clearTimeout(timer);
        this.modeKills.clear();
    }
}
