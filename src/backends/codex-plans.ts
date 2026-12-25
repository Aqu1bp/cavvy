// Codex's plans and its thread goal, including turns it starts itself.

import { decodeGoal, type CodexItem } from "./codex-protocol";
import { noteMessage, type TurnOutput } from "./codex-items";
import { codexGoal, describeCodexGoal } from "./codex-goal";
import { redact } from "../util/redact";
import { MODE_INFO, type PermissionMode } from "../permissions/modes";
import type { NativeGoal, GoalCommand } from "../agent/goal";
import { type Rpc, withTimeout } from "./codex-rpc";
import type { SteerMessage, BackendTurn, SessionHost, TurnSink } from "./types";
import type { CodexModes } from "./codex-modes";
import { joined, imagesOf, type CodexSteering } from "./codex-steering";

/** What Codex's own app sends once the user approves a plan. */
const IMPLEMENT_PLAN = "Implement the plan.";

/** How long a run waits for Codex to start the goal's next turn itself before it gives up on it. */
const GOAL_TURN_WAIT_MS = 60_000;

/** A plan Codex presented in a turn, waiting for the user's answer: its row in the conversation, and its text. */
export interface PresentedPlan {
    id: string;
    text: string;
    started: number;
}

interface PlansHost {
    readonly aborted: boolean;
    readonly cliSession: Pick<SessionHost, "approvePlan" | "mode" | "setMode">;
    fail(error: unknown, fallback: string): void;
    input(text: string, images: BackendTurn["images"]): unknown[];
    readonly modes: Pick<CodexModes, "completedTurns" | "goalPausedForMode" | "goalPauseOver" | "ownTurns" | "restartIfStale" | "restartUnder" | "started" | "stopTaken" | "stoppedForMode">;
    output(): TurnOutput;
    readonly rpc: Pick<Rpc, "request" | "done">;
    readonly sink: TurnSink;
    /** The turn waited on ended, as this. */
    ended(status: string | undefined): void;
    readonly steers: Pick<CodexSteering, "giveBack" | "heldOver" | "steerQueued" | "steerTurn" | "steerWaiting">;
    readonly t: Pick<BackendTurn, "signal" | "sink">;
    readonly threadEfforts: Map<string, string>;
    readonly threadId: string | undefined;
    readonly threadModels: ReadonlyMap<string, string>;
    turnDone(): void;
    /** This turn is the one waited on. */
    follow(turnId: string): void;
}

export class CodexPlans {
    constructor(private readonly host: PlansHost) {}

    /** Threads in Codex's own plan mode. It stays with the thread, after a resume too, until a turn/start says otherwise. */
    planThreads = new Set<string>();
    /** Plans presented, by the turn they came in (the last few). */
    private plans = new Map<string, PresentedPlan>();
    /** The plan being written: Codex's item, and its row. */
    private planWriting?: { item: string; id: string };
    /** The last plan's item id. */
    private lastPlan?: string;
    private planSeq = 0;
    /** The thread's goal (thread/goal/*) as Codex last reported it; undefined until it has. */
    goal?: NativeGoal | null;
    /** The goal goes on with the turn that's starting: made active once it has started, so Codex starts none of its own first. */
    private goalWaits = false;
    /** Turns Codex said it started that weren't the one waited on then: the goal's own, or one of ours said before its answer. */
    private startedTurns: string[] = [];
    /** Wakes the wait for the goal's next turn (one started, the goal changed, Codex gone). */
    goalWake?: () => void;

    /**
     * How a turn plans. Plan mode is Codex's own (`own`): it asks its questions and presents a plan the user answers
     * (reviewPlan). PLAN_NOTE instead where nobody could answer (-p, the SDK, a sub-agent), and with a goal, or none
     * known yet: Codex doesn't go on with one in its plan mode (0.177). `params` are turn/start's; `taken`: it was accepted with them.
     */
    planning(t: BackendTurn, mode: PermissionMode, model: string | undefined, effort: string | undefined, goal: boolean): { own: boolean; params: Record<string, unknown>; taken: () => void } {
        const thread = this.host.threadId!;
        // Codex wants the model by name here, and an effort left out goes back to the model's default (0.177).
        const id = model ?? this.host.threadModels.get(thread);
        const own = mode === "plan" && id !== undefined && !t.untilQuiet && !t.readOnly && !goal && this.goal !== undefined && this.goal?.status !== "active";
        const said = id !== undefined && (own || this.planThreads.has(thread));
        return {
            own,
            params: said ? { collaborationMode: { mode: own ? "plan" : "default", settings: { model: id, reasoning_effort: effort ?? this.host.threadEfforts.get(thread) ?? null, developer_instructions: null } } } : {},
            taken: () => {
                if (effort) this.host.threadEfforts.set(thread, effort);
                if (own) this.planThreads.add(thread);
                else if (said) this.planThreads.delete(thread);
            },
        };
    }

    /** The goal is going on, or will once the turn that's starting has started: a restart of that turn takes it along. */
    get goalGoesOn(): boolean {
        return this.goalWaits || this.goal?.status === "active";
    }

    /** A turn is about to start; `goal`: the goal goes on with it. */
    turnStarts(goal: boolean) {
        this.goalWaits = goal;
    }

    /** That turn has started: the goal it was for is active in Codex from here. */
    async goalStarts() {
        if (!this.goalWaits) return;
        const g = (await this.host.rpc.request("thread/goal/set", { threadId: this.host.threadId, status: "active" }))?.goal;
        this.goalWaits = false;
        this.host.modes.goalPauseOver();
        this.setGoal(g);
    }

    /** Codex writes its plan: its row shows from here. */
    planStarted(item: CodexItem) {
        // One item id per turn: a second plan in it (after a message steered into it) has a row of its own.
        const id = this.lastPlan === item.id ? `${item.id}-${++this.planSeq}` : item.id;
        this.lastPlan = item.id;
        this.planWriting = { item: item.id, id };
        this.host.sink.emit({ type: "tool_call_start", id, name: "ExitPlanMode" });
    }

    /** Codex's plan is written: a card in its turn. The user answers it once the turn is over (reviewPlan). */
    planPresented(item: CodexItem, turn: string) {
        if (this.planWriting?.item !== item.id) this.planStarted(item);
        const id = this.planWriting!.id;
        this.planWriting = undefined;
        const text = (item.text ?? "").trim();
        this.passPlan(turn);
        const plan: PresentedPlan = { id, text, started: Date.now() };
        this.host.sink.emit({ type: "tool_start", call: this.planCall(plan), title: "ExitPlanMode" });
        if (!text) return this.endPlan(plan, "failed", this.host.sink);
        this.plans.set(turn, plan);
        if (this.plans.size > 8) this.plans.delete(this.plans.keys().next().value!);
        // Part of what it said: another model the session goes on with reads it in the history.
        const out = this.host.output();
        noteMessage(out.answer, turn, "final_answer", text);
        out.texts.push(text);
    }

    private planCall(p: PresentedPlan) {
        return { type: "tool_call" as const, id: p.id, name: "ExitPlanMode", input: { plan: p.text } };
    }

    /** The plan `turn` presented, once: whoever takes it ends its row. */
    takePlan(turn: string | undefined): PresentedPlan | undefined {
        const p = turn === undefined ? undefined : this.plans.get(turn);
        if (p) this.plans.delete(turn!);
        return p;
    }

    /** What came after `turn`'s plan in it (the user's message, another plan) takes its place: as in Codex's own app, it isn't asked about. */
    passPlan(turn: string) {
        const p = this.takePlan(turn);
        if (p) this.endPlan(p, "passed", this.host.sink);
    }

    /**
     * A plan's row ends: as the user answered it, or without an answer (what they sent goes first, stopped, failed).
     * It goes to the run, which may outlive the plan's turn (Codex gone without ending it); in that turn, with its events (`sink`).
     */
    endPlan(p: PresentedPlan, how: "passed" | "stopped" | "failed" | { content: string; isError: boolean }, sink: TurnSink = this.host.t.sink) {
        const result =
            typeof how === "object" ? how
            : how === "passed" ? { content: "The user went on without answering this plan: keep planning.", isError: true }
            : how === "stopped" ? { content: "Interrupted by user", isError: true, display: { summary: "Interrupted" } }
            : { content: "Codex stopped before the plan could be answered.", isError: true, display: { summary: "Interrupted" } };
        sink.emit({ type: "tool_end", call: this.planCall(p), result, durationMs: Date.now() - p.started });
    }

    /**
     * The user looks at Codex's plan, its turn over, as Codex's own app asks then: approved, Codex carries it out in
     * the mode they chose; with words, it goes on planning with them. What to send it, or undefined: nothing.
     */
    async reviewPlan(p: PresentedPlan): Promise<{ text: string; request?: string } | undefined> {
        const host = this.host.cliSession;
        // A message of theirs waits for this run to end: it goes first.
        if (this.host.steers.heldOver) return void this.endPlan(p, "passed");
        // Out of plan mode since: the plan stays in the conversation, with nothing to answer (as in Codex's app).
        if (host.mode() !== "plan") return void this.endPlan(p, { content: "Plan mode had ended before the plan was written.", isError: true });
        const signal = this.host.t.signal;
        let off = () => {};
        const stopped = new Promise<undefined>((resolve) => {
            // An answer that stops the run itself (the plan taken to another session) comes first.
            const stop = () => setTimeout(() => resolve(undefined), 0);
            signal.addEventListener("abort", stop, { once: true });
            off = () => signal.removeEventListener("abort", stop);
            if (signal.aborted) stop();
        });
        const a = await Promise.race([host.approvePlan(p.text), stopped]).finally(off);
        const feedback = a?.feedback?.trim();
        if (a?.handoff) return void this.endPlan(p, { content: "The user is carrying out this plan in another session instead.", isError: true });
        if (!a || signal.aborted) return void this.endPlan(p, "stopped");
        if (a.approved) {
            const mode = a.mode ?? "default";
            host.setMode(mode);
            this.endPlan(p, { content: `The user approved the plan (permission mode: ${MODE_INFO[mode].label}).`, isError: false });
            return { text: IMPLEMENT_PLAN };
        }
        this.endPlan(p, { content: feedback ? `The user wants changes to the plan:\n${feedback}` : "The user rejected the plan.", isError: true });
        return feedback ? { text: feedback, request: feedback } : undefined;
    }

    /** One Codex started itself, for the goal (it may start as the last ends, before that end is taken in). */
    started(id: string) {
        this.startedTurns.push(id);
        if (this.startedTurns.length > 16) this.startedTurns.shift();
        this.host.modes.started(id);
        this.goalWake?.();
    }

    // Codex's turns stopped for the mode before this one: this one goes on in their place, not after them.
    skipStopped() {
        this.startedTurns = this.startedTurns.filter((id) => !this.host.modes.stoppedForMode.has(id));
    }

    setGoal(raw: unknown) {
        const goal = decodeGoal(raw);
        if (goal === undefined) return;
        this.goal = codexGoal(goal);
        // Paused for a mode change only until the goal's next turn has started: still going, as the user sees it.
        const shown = this.host.modes.goalPausedForMode && this.goal?.status === "paused" ? { ...this.goal, status: "active" as const } : this.goal;
        this.host.sink.emit({ type: "goal", goal: shown });
        this.goalWake?.();
    }

    /** The thread's goal, read before a prompt. Waited for only where it decides how the turn plans (planning). */
    async goalKnown() {
        const read = this.readGoal();
        if (this.host.cliSession.mode() === "plan" && this.goal === undefined) await read;
    }

    /** What the thread's goal is now, for the UI (a Codex without goals answers with an error: nothing to show). */
    async readGoal() {
        try {
            const r = await withTimeout(this.host.rpc.request("thread/goal/get", { threadId: this.host.threadId }), 5000, "");
            if (this.goal === undefined) this.setGoal(r?.goal);
        } catch {
            // An older Codex: no goals.
        }
    }

    /** /goal on Codex: answered here (a notice), or the text of the goal's first turn. */
    async goalCommand(c: GoalCommand): Promise<{ text: string } | undefined> {
        const say = (message: string, level: "info" | "warn" | "error" = "info") => void this.host.sink.emit({ type: "notice", level, message });
        if (c.kind === "invalid") return void say(c.message, "error");
        const threadId = this.host.threadId;
        this.goalWaits = false;
        let raw: unknown;
        try {
            raw = (await this.host.rpc.request("thread/goal/get", { threadId }))?.goal;
        } catch (e) {
            return void say(`This Codex doesn't keep goals (${redact((e as Error).message).replace(/^Codex:\s*/, "")}). Update Codex to use /goal with it.`, "error");
        }
        this.setGoal(raw);
        const current = this.goal ?? null;
        if (c.kind === "status") return void say(current ? describeCodexGoal(current) : "No goal set.");
        if (c.kind === "clear") {
            const r = await this.host.rpc.request("thread/goal/clear", { threadId });
            this.setGoal(null);
            return void say(r?.cleared === false || !current ? "No goal set" : `Goal cleared: ${current.condition}`);
        }
        if (!current && c.kind !== "set") return void say("No goal set. /goal <condition> sets one.");
        if (c.kind === "pause") {
            this.setGoal((await this.host.rpc.request("thread/goal/set", { threadId, status: "paused" }))?.goal);
            return void say("Goal paused. /goal resume continues it.");
        }
        if (c.kind === "resume") return { text: "" };
        if (current) await this.host.rpc.request("thread/goal/clear", { threadId });
        // Paused until its first turn has started, so Codex doesn't start one of its own first.
        this.setGoal((await this.host.rpc.request("thread/goal/set", { threadId, objective: c.condition, status: "paused" }))?.goal);
        return { text: c.condition };
    }

    /** Wait on a turn Codex started itself (it may have ended already: as it ended then), with the user's messages put into it. */
    async adoptTurn(id: string, messages?: SteerMessage[]) {
        // Words or an image to put in (a turn/steer with neither would be empty).
        const some = Boolean(messages?.some((m) => m.text || m.images.length));
        this.host.follow(id);
        const ended = this.host.modes.completedTurns.get(id);
        if (this.host.modes.stopTaken(id) && ended !== undefined) {
            // Stopped as it started, for the mode: restarted under it, with the messages.
            this.host.ended(ended.status);
            this.host.modes.restartUnder(this.host.cliSession.mode());
            if (some) this.host.steers.giveBack(messages!);
            this.host.turnDone();
            return;
        }
        if (ended !== undefined) {
            this.host.ended(ended.status);
            if (ended.status === "failed") this.host.fail(ended.error, "Codex reported a failed turn");
            if (some) this.host.steers.giveBack(messages!);
            this.host.turnDone();
            return;
        }
        // Started under the thread's policy: stale for the mode now, the messages go into its restart instead.
        if (this.host.modes.restartIfStale()) {
            if (some) this.host.steers.giveBack(messages!);
            return;
        }
        if (some) await this.host.steers.steerTurn(id, this.host.input(joined(messages!), imagesOf(messages!)), joined(messages!), { dropped: () => void this.host.steers.giveBack(messages!) });
        // Sent while no turn was running (waiting for this one): it can take them now.
        if (this.host.steers.steerWaiting) this.host.steers.steerQueued();
    }

    /** The turn Codex starts by itself while the goal is active; undefined once the goal isn't (or Codex is gone, or it was stopped). */
    async nextGoalTurn(waitMs = GOAL_TURN_WAIT_MS, warn = true): Promise<string | undefined> {
        const deadline = Date.now() + waitMs;
        while (!this.host.aborted && this.goal?.status === "active") {
            // The newest Codex started that wasn't started here, still going (or failed: that's said).
            const id = this.startedTurns.filter((t) => !this.host.modes.ownTurns.has(t) && (!this.host.modes.completedTurns.has(t) || this.host.modes.completedTurns.get(t)!.status === "failed" || this.host.modes.stoppedForMode.has(t))).at(-1);
            this.startedTurns = [];
            if (id) return id;
            const left = deadline - Date.now();
            if (left <= 0) {
                if (!warn) return undefined;
                this.host.sink.emit({ type: "notice", level: "warn", message: "Codex didn't go on with the goal by itself, so it's paused. /goal resume continues it." });
                return undefined;
            }
            const woke = new Promise<boolean>((r) => (this.goalWake = () => r(false)));
            const timer = setTimeout(this.goalWake!, left);
            const gone = await Promise.race([woke, this.host.rpc.done.then(() => true)]);
            clearTimeout(timer);
            this.goalWake = undefined;
            if (gone) return undefined;
        }
        return undefined;
    }
}
