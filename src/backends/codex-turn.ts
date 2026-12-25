// One turn of Codex: its thread started or resumed, the prompt and what follows it sent, its events shown, its
// requests answered.

import { effortFor } from "../config/settings";
import { decodeThread, decodeTurn, badPatch, decodeNotification, type UsageReport, type CodexNotification, type CodexItem } from "./codex-protocol";
import { join } from "path";
import type { AgentEvent } from "../agent/agent";
import { cliNotice } from "./notice-data";
import { limitAccountLabel, resetSentence, limitStopOf, parseCodexRateLimits, mergeLimits, limitStopReport, codexReachedType, creditsNote, limitNotice } from "./limits";
import { answerOf, codexAttempt, codexRetryReason, codexWarning, TOKEN_FIELDS, minus, type SubAgent, type TurnOutput, type Tokens } from "./codex-items";
import { codexInput, pastedPrompt, skillFolder, codexSkills, type CodexSkill } from "./native-skills";
import { codexGoalCommand } from "./codex-goal";
import { ProviderError, type Usage, type ImagePart } from "../providers/types";
import { redact } from "../util/redact";
import { orchestratorConfig, hookServerConfig, codexMcpOverrides } from "./codex-mcp";
import { APP_TITLE } from "../config/paths";
import { signInAdvice } from "./account-login";
import { turnAccount, type LimitOrdering } from "./codex-account";
import { CODEX_HOOK_SERVER, codexHookFailed } from "./codex-hooks";
import { stopTiming, cliMessage } from "./cli";
import { codexPolicy, READ_ONLY_LISTENER_NOTE, LISTENER_NOTE, modeNote, modeSwitched } from "./codex-policy";
import type { PermissionMode } from "../permissions/modes";
import type { ProviderDef } from "../providers/registry";
import type { PlanLimits } from "../server/protocol/accounts";
import { Rpc, withTimeout, spawnRpc, handshake, toolsRejected, threadGone, clientMessageId, CodexAnswerError, CodexNotSent } from "./codex-rpc";
import type { SteerMessage, BackendTurn, SessionHost, TurnSink, BackendResult, BackendPermission } from "./types";
import { CodexSteering, joined, imagesOf } from "./codex-steering";
import { CodexAgents } from "./codex-agents";
import { CodexModes } from "./codex-modes";
import { CodexPlans, type PresentedPlan } from "./codex-plans";
import { CodexRequests, type Origin } from "./codex-requests";
import { CodexOutput } from "./codex-output";

export { joined, imagesOf } from "./codex-steering";
export { ASKED, type Origin } from "./codex-requests";
export type { PresentedPlan } from "./codex-plans";

/** Codex's fast service tiers: "priority" in its catalog (0.163), "fast" in older ones. */
export const FAST_TIERS = new Set(["fast", "priority"]);

/** Notifications about any thread's actions (its reviewer's verdicts): shown whichever thread they're for. */
const ANY_THREAD = new Set(["guardianWarning", "item/autoApprovalReview/started", "item/autoApprovalReview/completed"]);

/** With the user's messages to send while the goal is active: how long Codex gets to start its next turn, which takes them. */
const GOAL_TURN_GRACE_MS = 1500;

/** What a thread is opened with (thread/start, thread/resume, thread/fork). */
interface ThreadSettings {
    model?: string;
    params: Record<string, unknown>;
    /** What to ask with instead when Codex refuses the config of Cavvy's server (by its name). */
    withoutTools?: { server: string; params: Record<string, unknown> };
}

/** The thread a run goes on in. */
interface OpenThread {
    model?: string;
    /** Cavvy's skills, as Codex lists them; undefined where it can't. */
    skills?: CodexSkill[];
    /** Its service tier as last reported or set. */
    tier?: string | null;
}

/** What the next turn of a run starts with. */
interface NextTurn {
    text: string;
    /** What the user typed, which `text` ends with (then `after`): its /name and $name are skills to run (not a goal's condition). */
    request?: string;
    after: string;
    images: ImagePart[];
    /** Make the goal active once its first turn has started (so Codex doesn't start one of its own first). */
    activate: boolean;
    /** A turn Codex started itself for the goal: waited on instead of starting one. */
    adopt?: string;
    /** The user's messages for the turn adopted: they go into it (turn/steer). */
    pending?: SteerMessage[];
    /** The user's queued messages that `text` carries (not the prompt itself, which the session keeps). */
    queued?: SteerMessage[];
}

/** The result of a run Codex took nothing of. */
const refusal = (error: string): BackendResult => ({ reason: "error", text: "", actions: [], error, refused: true });

export class CodexTurn {
    protected rpc!: Rpc;
    /** Running the compaction Cavvy asked for. */
    protected compacting = false;
    protected threadId?: string;
    protected turnId?: string;
    /** Turns (of any thread) that started while connected: their usage is new spend. */
    protected turnsSeen = new Set<string>();
    /**
     * Where the run's prompt is: not sent yet; turn/start sent and not answered; refused (Codex answered turn/start with
     * an error, and no turn of its own took it); taken (turn/start answered, or a turn of Codex's own took it). A failure
     * while still "sending" (Codex gone before it answered) can't tell whether Codex has it: counted as delivered.
     */
    private promptDelivery: "unsent" | "sending" | "refused" | "taken" = "unsent";
    /** Each thread's token totals as Codex last reported them. */
    protected totals = new Map<string, Tokens>();
    protected threadModels = new Map<string, string>();
    /** Each thread's reasoning effort as Codex last reported it or was told it. */
    protected threadEfforts = new Map<string, string>();

    /**
     * The effort to ask for. A turn that names none keeps the thread's last one (0.177 to 0.180), so a thread left at
     * persistent is told the model's own: persistent turned off, or a model without it, doesn't run on at it.
     */
    protected effortOf(t: BackendTurn): string | undefined {
        const effort = effortFor(t.model, t.effort);
        if (effort && (!t.model.effortLevels || t.model.effortLevels.includes(effort))) return effort;
        return this.threadEfforts.get(this.threadId ?? "") === "persistent" ? (t.model.defaultEffort ?? "medium") : undefined;
    }
    /** A reroute applies to the reported turn, not the next request for the thread. */
    protected turnModels = new Map<string, string>();
    protected aborted = false;
    protected failure?: string;
    protected status?: string;
    /** Which attempt it last said it was at (codexAttempt): waiting for the network, it says none. */
    private retries = 1;
    protected billedToPlan = false;
    protected limitNoted = false;
    /** The turn failed on the plan's usage limit (usageLimitExceeded). */
    protected limitHit = false;
    /** The plan's limits as this turn has heard them. */
    protected limits?: PlanLimits;
    protected turnDone?: () => void;
    /** Stopped by the user with the goal active: its pause, which goes in before Codex is stopped. */
    private pausing?: Promise<void>;
    /** Stops a Codex that doesn't answer the user's interrupt. */
    private abortTimer?: ReturnType<typeof setTimeout>;

    constructor(
        protected def: ProviderDef,
        protected t: BackendTurn,
        /** Sub-agents' labels by thread, kept across turns (the client's). */
        labels = new Map<string, string>(),
        protected limitUpdates: LimitOrdering = { revision: 0, reads: 0, acceptedRead: 0 },
    ) {
        // Read through the turn: a live connection changes runs and routes events as they come.
        const self = this;
        const host = {
            get aborted() { return self.aborted; },
            get agents() { return self.agents; },
            get cliSession() { return self.cliSession; },
            get def() { return self.def; },
            labels,
            get modes() { return self.modes; },
            get plans() { return self.plans; },
            get requests() { return self.requests; },
            get rpc() { return self.rpc; },
            get sink() { return self.sink; },
            get status() { return self.status; },
            get steers() { return self.steers; },
            get stream() { return self.stream; },
            get t() { return self.t; },
            threadEfforts: this.threadEfforts,
            get threadId() { return self.threadId; },
            threadModels: this.threadModels,
            get turnId() { return self.turnId; },
            askAsync: (item: CodexItem, turn?: string) => this.askAsync(item, turn),
            ended: (status: string | undefined) => void (this.status = status),
            fail: (error: unknown, fallback: string) => this.fail(error, fallback),
            follow: (turnId: string) => void (this.turnId = turnId),
            forgetSub: (thread: string) => this.forgetSub(thread),
            input: (text: string, images: BackendTurn["images"]) => this.input(text, images),
            onItemCompleted: (item: CodexItem, turn?: string, sub?: SubAgent) => this.onItemCompleted(item, turn, sub),
            onItemStarted: (item: CodexItem, sub?: SubAgent) => this.onItemStarted(item, sub),
            output: () => this.output(),
            sayStoppedSubs: () => this.sayStoppedSubs(),
            stoppedCodex: (why: string) => void (this.failure = why),
            subAsk: (from?: Origin) => this.subAsk(from),
            turnDone: () => this.turnDone?.(),
        };
        this.steers = new CodexSteering(host);
        this.agents = new CodexAgents(host);
        this.modes = new CodexModes(host);
        this.plans = new CodexPlans(host);
        this.requests = new CodexRequests(host);
        this.stream = new CodexOutput(host);
    }

    protected readonly steers: CodexSteering;
    protected readonly agents: CodexAgents;
    protected readonly modes: CodexModes;
    protected readonly plans: CodexPlans;
    protected readonly requests: CodexRequests;
    protected readonly stream: CodexOutput;

    modeChanged(m: PermissionMode) {
        this.modes.modeChanged(m);
    }

    /** Where what the main thread says and does goes: this turn's (a live connection's: the Codex turn's it's in). */
    protected output(): TurnOutput {
        return this.stream;
    }

    protected onItemStarted(item: CodexItem, sub?: SubAgent) {
        this.stream.onItemStarted(item, sub);
    }

    protected onItemCompleted(item: CodexItem, turn: string | undefined, sub?: SubAgent) {
        this.stream.onItemCompleted(item, turn, sub);
    }

    protected askAsync(item: CodexItem, turn?: string) {
        return this.requests.askAsync(item, turn);
    }

    protected onRequest(method: string, p: unknown) {
        return this.requests.onRequest(method, p);
    }

    /**
     * What a request of one of Codex's sub-agents says besides its label. Here nothing: the process ends with the
     * turn, and its prompts with it. The live app-server's sub-agents go on past the turn (CodexLiveConnection).
     */
    protected subAsk(_from: Origin | undefined): Pick<BackendPermission, "background" | "signal"> {
        return {};
    }

    /** Tell Codex of them outside a turn's restart: in the steering chain, so a turn ending meanwhile waits for it. */
    protected sayStoppedSubs() {
        const said = this.agents.subsNote().then((note) => note && this.steers.steer(`<system-reminder>\n${note}\n</system-reminder>`));
        this.steers.waitFor(said);
    }

    /** Messaged again, it shows as one set going again, under a call of its own. */
    protected forgetSub(thread: string) {
        this.agents.subs.delete(thread);
    }

    /** The session's side of the host: permissions, usage, background tasks. */
    protected get cliSession(): SessionHost {
        return this.t.session;
    }

    /** This turn's events and steering. */
    protected get sink(): TurnSink {
        return this.t.sink;
    }

    /** The mode of the agent running this turn, as it is now. */
    agentMode(): PermissionMode {
        return this.cliSession.mode();
    }

    async run(opts: { compact?: boolean } = {}): Promise<BackendResult> {
        const t = this.t;
        if (t.signal.aborted) return { reason: "aborted", text: "", actions: [], refused: true };
        // PreToolUse and sub-agent hooks go to Codex as its own, calling back to Cavvy, which runs them.
        this.requests.registerHooks();
        try {
            this.rpc = spawnRpc(this.def.id, t.cwd, (m, p) => this.onNotification(m, p), (m, p) => this.onRequest(m, p), { trusted: t.trusted, accountId: t.accountId, hooks: this.requests.nativeEvents });
        } catch (e) {
            // It isn't there to run: nor is anything to call back.
            this.requests.close();
            throw e;
        }
        t.signal.addEventListener("abort", this.onAbort, { once: true });
        // A message to steer with goes into the running turn as it's sent (turn/steer), not at its end.
        const stopSteering = opts.compact ? undefined : this.sink.onQueued?.(() => this.steers.steerQueued());
        try {
            const thread = (await this.signedOut()) ?? (await this.openThread(opts));
            if ("reason" in thread) return thread;
            this.cliSession.sessionId(this.threadId!);
            await this.converse(thread, opts);
            // Codex's error may not say when the limit resets; its limits do.
            if (this.limitHit && !this.limits?.resetsAt && !this.aborted) await this.readLimits();
        } catch (e) {
            if (!this.aborted) this.failure = this.modes.modeKilled ?? redact((e as Error).message);
        } finally {
            await this.stopCodex(stopSteering);
        }
        return this.outcome();
    }

    /** The user stopped the turn. */
    private readonly onAbort = () => {
        this.aborted = true;
        // Stopped by the user: Codex mustn't go on with the goal by itself (as T3 Code stops it).
        if (this.threadId && this.plans.goal?.status === "active")
            this.pausing = withTimeout(this.rpc.request("thread/goal/set", { threadId: this.threadId, status: "paused" }), 2000, "").then(
                (r) => r?.goal && this.plans.setGoal(r.goal),
                () => {},
            );
        this.plans.goalWake?.();
        if (this.threadId && this.turnId) {
            this.modes.interrupt();
            // It answers an interrupt with turn/completed; if it doesn't, stop it.
            this.abortTimer = setTimeout(() => void this.rpc.proc.kill(), stopTiming.interruptMs);
        } else void (this.pausing ?? Promise.resolve()).then(() => this.rpc.proc.kill()); // still starting, or between the goal's turns: nothing to interrupt
    };

    /** Shakes hands with Codex: the turn's result when it isn't signed in. */
    private async signedOut(): Promise<BackendResult | undefined> {
        await withTimeout(handshake(this.rpc, true), 30_000, "Codex didn't start (no answer to initialize)");
        const account = await turnAccount(this.rpc, this.t.signal);
        if (!account.type && account.requiresAuth) return refusal(`Codex isn't signed in. ${signInAdvice(this.def.id, this.t.accountId)}`);
        this.billedToPlan = account.type === "chatgpt";
        // Where the plan stands before the first update comes (they come only as it changes).
        if (this.billedToPlan) void this.readLimits();
        if (this.requests.hookServer) this.requests.nativeHooks = await this.requests.hooksTaken(this.t.cwd);
        return undefined;
    }

    /** Starts, resumes or forks the thread this run goes on in (threadId); the turn's result when that can't be done. */
    private async openThread(opts: { compact?: boolean }): Promise<OpenThread | BackendResult> {
        const t = this.t;
        const settings = await this.threadSettings();
        if (typeof settings === "string") return refusal(settings);
        // Cavvy's skills go to Codex as a skills root of its own, so it lists them to its model and runs them itself.
        const skills = opts.compact ? [] : await this.nativeSkills(t);
        if (!t.resumeId) {
            const r = await this.askForThread("thread/start", settings, {});
            this.threadId = decodeThread(r)?.id;
            if (this.threadId) this.noteThread(r, true);
            if (!this.threadId) throw new ProviderError("Codex didn't start a thread");
            return { model: settings.model, skills, tier: r?.serviceTier };
        }
        try {
            // Shared with a forked session: a copy of it goes on (a new thread), never the thread itself.
            const r = await this.askForThread(t.forkSession ? "thread/fork" : "thread/resume", settings, { threadId: t.resumeId, excludeTurns: true });
            this.threadId = decodeThread(r)?.id ?? (t.forkSession ? undefined : t.resumeId);
            if (!this.threadId || (t.forkSession && this.threadId === t.resumeId)) throw new ProviderError("Codex didn't fork the thread");
            this.noteThread(r);
            return { model: settings.model, skills, tier: r?.serviceTier };
        } catch (e) {
            // Stopped by esc: the thread is fine and is resumed next time.
            if (this.aborted) throw e;
            return { ...refusal(`Couldn't ${t.forkSession ? "fork" : "resume"} the Codex thread: ${(e as Error).message}`), resumeFailed: threadGone(e, t.resumeId) };
        }
    }

    /** What the thread is opened with: its policy, its instructions, and the MCP servers it has. A string is why it can't be. */
    private async threadSettings(): Promise<ThreadSettings | string> {
        const t = this.t;
        // The thread's policy, from one reading of the mode: what Codex's own goal turns run under (threadMode).
        const startMode = this.cliSession.mode();
        const model = t.model.id === "default" ? undefined : t.model.id;
        let o = t.orchestrator;
        const overrides = await this.mcpOverrides(t.cwd, Boolean(t.readOnly), [o?.name, this.requests.nativeHooks ? CODEX_HOOK_SERVER : undefined].filter((n): n is string => Boolean(n)));
        if (typeof overrides === "string") return overrides;
        const off = overrides.config;
        if (overrides.collisions.includes(CODEX_HOOK_SERVER)) {
            this.sink.emit({ type: "notice", level: "warn", message: `Codex already has a server named ${CODEX_HOOK_SERVER}; it is disabled, and ${APP_TITLE} runs your hooks the older way this turn${this.requests.nativeEvents.includes("PreToolUse") ? ", asking about every command so your PreToolUse hooks see them" : ""}.` });
            this.requests.nativeHooks = false;
        }
        const policy = this.policyFor(startMode);
        if (o && overrides.collisions.includes(o.name)) {
            this.sink.emit({ type: "notice", level: "warn", message: "Codex already has a server named cavvy; it is disabled and this turn runs without Cavvy delegation to avoid merging server configurations." });
            o = undefined;
        }
        const baseInstructions = [t.appendSystemPrompt, t.readOnly ? READ_ONLY_LISTENER_NOTE : LISTENER_NOTE].filter(Boolean).join("\n\n") || undefined;
        const developerInstructions = [baseInstructions, o?.instructions].filter(Boolean).join("\n\n") || undefined;
        const withHooks = (config: Record<string, unknown> | undefined) =>
            this.requests.nativeHooks && this.requests.hookServer ? { ...config, mcp_servers: { ...(config?.mcp_servers as Record<string, unknown> | undefined), ...hookServerConfig(this.requests.hookServer) } } : config;
        const config = withHooks(o && !t.readOnly ? { ...off, mcp_servers: { ...off?.mcp_servers, ...(orchestratorConfig(o).mcp_servers as Record<string, unknown>) } } : off);
        const fastTier = this.tierFor(t.fastMode);
        this.modes.threadMode = startMode;
        return {
            model,
            params: { cwd: t.cwd, model, ...(fastTier ? { serviceTier: fastTier } : {}), approvalPolicy: policy.approvalPolicy, sandbox: policy.sandbox, approvalsReviewer: policy.approvalsReviewer, developerInstructions, ...(config ? { config } : {}) },
            ...(o && !t.readOnly ? { withoutTools: { server: o.name, params: { config: withHooks(off), developerInstructions: baseInstructions } } } : {}),
        };
    }

    /** Opens the thread. A Codex that won't take the config of Cavvy's server still gets its thread, without it. */
    private async askForThread(method: string, settings: ThreadSettings, which: Record<string, unknown>): Promise<any> {
        const params = { ...settings.params, ...which };
        try {
            return await this.rpc.request(method, params);
        } catch (e) {
            const without = settings.withoutTools;
            if (this.aborted || !without || !toolsRejected(e, without.server)) throw e;
            const r = await this.rpc.request(method, { ...params, ...without.params });
            this.sink.emit({ type: "notice", level: "warn", message: `Codex didn't accept ${APP_TITLE}'s tools (${redact((e as Error).message).replace(/^Codex:\s*/, "")}); this turn runs without them, preserving MCP restrictions.` });
            return r;
        }
    }

    private policyFor(mode: PermissionMode) {
        return codexPolicy(mode, this.t.additionalDirectories, Boolean(this.t.readOnly), this.requests.hooked("PreToolUse") && !this.requests.nativeHooks);
    }

    /**
     * Fast is the catalog's tier for it. Standard sends nothing (a Codex from before "default" was a
     * tier name refuses it), except null to take a thread on a fast tier (an earlier fast turn, or
     * Codex's own config) back off it: 0.163 puts it on "default". Other tiers set in Codex (flex) are left alone.
     */
    private tierFor(fast: boolean | undefined): string | undefined {
        return fast && this.t.model.supportsFastMode ? this.t.model.fastModeTier : undefined;
    }

    /** Does what the prompt asks in the open thread: a /goal answered, a compaction, or turns until nothing is left to go on with. */
    private async converse(thread: OpenThread, opts: { compact?: boolean }) {
        const t = this.t;
        // /goal goes to Codex's own thread goal. A set or a resume runs a turn here (a resume's has no input, as
        // T3 Code's), under the mode, model and speed as they are now; the goal is made active once it has started.
        const goalCommand = opts.compact ? undefined : codexGoalCommand(t.prompt);
        const goalTurn = goalCommand ? await this.plans.goalCommand(goalCommand) : undefined;
        if (!goalCommand) await this.plans.goalKnown();
        if (goalCommand && !goalTurn) return; // Answered: no turn.
        if (opts.compact) {
            this.compacting = true;
            await this.waitFor(() => this.rpc.request("thread/compact/start", { threadId: this.threadId }));
            return;
        }
        const next: NextTurn = {
            text: goalTurn ? [t.goalContext, goalTurn.text].filter(Boolean).join("\n\n") : t.prompt,
            request: goalTurn ? undefined : t.request,
            after: goalTurn ? "" : (t.requestAfter ?? ""),
            // A new goal's images go with its first turn (/goal resume takes none).
            images: t.images,
            activate: Boolean(goalTurn),
        };
        do await this.takeTurn(next, thread);
        while (await this.goesOn(next));
    }

    /** One turn from its start to its end: started here, or one of Codex's own waited on (adopt). */
    private async takeTurn(next: NextTurn, thread: OpenThread) {
        const t = this.t;
        if (!next.adopt) await this.agents.reloadSubs();
        // Paused in Codex for a mode change: active again once this turn (under the mode) has started.
        if (this.modes.goalPausedForMode && !next.adopt) next.activate = true;
        // The policy for the mode as it is now: it may have changed since the last turn.
        const mode = this.cliSession.mode();
        const policy = this.policyFor(mode);
        const effort = this.effortOf(t);
        const planning = this.plans.planning(t, mode, thread.model, effort, next.activate);
        const note = planning.own ? undefined : modeNote(mode);
        const asked = thread.skills ? codexInput(next.text, next.request, thread.skills, t.skills, next.after) : { text: pastedPrompt(next.text, next.request, t.skills ?? [], next.after), items: [] };
        const input = [...this.input(note ? `${note}\n\n${asked.text}` : asked.text, next.images), ...asked.items];
        this.modes.turnMode = mode;
        if (!next.adopt) this.plans.turnStarts(next.activate);
        // The speed as it is now too: a sub-agent's session may have changed it since (its turn restarting, a queued message).
        const tier = this.tierFor(this.cliSession.fastMode?.() ?? t.fastMode);
        const serviceTier = tier ?? (typeof thread.tier === "string" && FAST_TIERS.has(thread.tier) ? null : undefined);
        // Queued and restarted turns explicitly request this model again, even after a reroute.
        if (thread.model) this.threadModels.set(this.threadId!, thread.model);
        const params = { threadId: this.threadId, input, cwd: t.cwd, model: thread.model, effort, serviceTier, approvalPolicy: policy.approvalPolicy, sandboxPolicy: policy.sandboxPolicy, approvalsReviewer: policy.approvalsReviewer, summary: "auto", ...planning.params };
        await this.waitFor(async () => {
            if (next.adopt) return this.waitOnCodexsTurn(next);
            const started = await this.startTurn(next, mode, params);
            if (!started) return;
            this.modes.threadMode = mode;
            planning.taken();
            await this.turnStarted(next, mode);
        });
        if (serviceTier !== undefined) thread.tier = serviceTier ?? "default";
    }

    /** A turn Codex started itself for the goal is the one waited on, with the user's messages in it. */
    private async waitOnCodexsTurn(next: NextTurn) {
        this.promptDelivery = "taken";
        // Codex's own turn runs under the thread's policy: a mode changed since restarts it (waitFor checks).
        this.modes.adopt(next.adopt!);
        await this.plans.adoptTurn(next.adopt!, next.pending);
        next.adopt = next.pending = undefined;
    }

    /** Has Codex start the turn (turnId). False when it refused because the goal's next turn had started: that one is waited on instead. */
    private async startTurn(next: NextTurn, mode: PermissionMode, params: Record<string, unknown>): Promise<boolean> {
        for (let attempt = 0; ; attempt++) {
            // Not beside a turn of Codex's that was stopped for the mode and hasn't ended yet.
            await this.modes.stoppedEnded();
            this.modes.begin(mode);
            if (this.promptDelivery !== "taken") this.promptDelivery = "sending";
            try {
                const r = await this.rpc.request("turn/start", { ...params, clientUserMessageId: clientMessageId("turn") }).finally(() => (this.modes.starting = false));
                this.turnId = decodeTurn(r)?.id;
                if (!this.turnId) throw new ProviderError("Codex didn't confirm which turn started");
                this.promptDelivery = "taken";
                return true;
            } catch (e) {
                // Any turn that started meanwhile was Codex's own.
                this.modes.settleStarted(undefined);
                if (!(e instanceof CodexAnswerError)) {
                    if (e instanceof CodexNotSent) this.notTaken(next);
                    throw e;
                }
                // Refused for a turn of Codex's that's being stopped for the mode: again once it has ended.
                if (attempt === 0 && !this.aborted && [...this.modes.stoppedForMode].some((id) => this.modes.running.has(id))) continue;
                // Codex started the goal's next turn first (and so refused this one): the user's messages go into that one.
                const id = this.plans.goal?.status === "active" && !next.activate ? await this.plans.nextGoalTurn(GOAL_TURN_GRACE_MS, false) : undefined;
                if (!id) {
                    this.notTaken(next);
                    throw e;
                }
                // Under the thread's policy, as any turn Codex starts itself, not this one's mode.
                this.modes.adopt(id);
                this.promptDelivery = "taken";
                await this.plans.adoptTurn(id, [{ text: next.text, images: next.images, documents: [] }]);
                return false;
            }
        }
    }

    /** Codex took nothing of the turn: the messages it was for aren't lost with it, they're saved for the next turn. */
    private notTaken(next: NextTurn) {
        if (next.queued) this.steers.giveBack(next.queued);
        if (this.promptDelivery !== "taken") this.promptDelivery = "refused";
    }

    /** The turn asked for here has started, under `mode`. */
    private async turnStarted(next: NextTurn, mode: PermissionMode) {
        // Which turn that started meanwhile was this one: the others were Codex's own.
        this.modes.settleStarted(this.turnId, mode);
        this.plans.skipStopped();
        if (this.turnId) {
            this.turnsSeen.add(this.turnId);
            this.modes.ownTurns.add(this.turnId);
        }
        // The mode changed while it was starting: restarted under it, before anything goes into it.
        if (this.modes.restartIfStale()) return;
        // Sent while the turn was starting: it can take them now.
        if (this.turnId && this.steers.steerWaiting) this.steers.steerQueued();
        if (next.activate && this.turnId && !this.aborted) {
            next.activate = false;
            await this.plans.goalStarts();
        }
    }

    /** The turn has ended: whether another follows, and with what (`next`). */
    private async goesOn(next: NextTurn): Promise<boolean> {
        const plan = this.plans.takePlan(this.turnId);
        this.turnId = undefined;
        // Codex gone before the turn's end: nothing could carry its plan out.
        if (this.aborted || this.status === "failed" || (plan && this.failure)) {
            if (plan) this.plans.endPlan(plan, this.aborted ? "stopped" : "failed");
            return false;
        }
        next.images = [];
        const restart = this.modes.takeRestart();
        next.request = undefined;
        next.after = "";
        if (restart) {
            if (plan) this.plans.endPlan(plan, "passed");
            await this.restarted(next, restart);
            return true;
        }
        // A steer on its way when the turn ended: whether Codex took it decides what's next.
        await this.steers.steering;
        const followUp = this.steers.takeFollowUp();
        // One with attachments isn't taken here: it stays queued, and goes as a prompt of its own once this run ends.
        const messages: SteerMessage[] = followUp ? [{ text: followUp, images: [], documents: [] }] : this.steers.takeUnsteered() ?? await this.steers.holdOver(await this.sink.drainQueued(() => this.steers.progress()));
        if (!messages.length) return this.goesOnUnasked(next, plan);
        if (plan) this.plans.endPlan(plan, "passed");
        await this.withMessages(next, messages);
        return true;
    }

    /** The next turn is the one stopped for a mode change, going on under `mode`. */
    private async restarted(next: NextTurn, { mode, goal }: { mode: PermissionMode; goal: boolean }) {
        // Stopped for the mode, not by the user: the goal goes on once the restarted turn has started.
        if (goal) next.activate = true;
        const stopped = await this.agents.subsNote();
        next.text = stopped ? `${modeSwitched(mode)}\n\n<system-reminder>\n${stopped}\n</system-reminder>` : modeSwitched(mode);
        // A steer the interrupt beat goes in with it, not after the restarted turn.
        await this.steers.steering;
        next.queued = this.steers.takeUnsteered();
        if (next.queued) next.text = [next.text, joined(next.queued)].filter(Boolean).join("\n\n");
        next.images = imagesOf(next.queued);
    }

    /** No message waits: what goes on is the goal, or the plan once the user has answered it. */
    private async goesOnUnasked(next: NextTurn, plan: PresentedPlan | undefined): Promise<boolean> {
        // The goal still active: Codex goes on with it in a turn of its own, which this run waits for.
        if (this.plans.goal?.status === "active") next.adopt = await this.plans.nextGoalTurn();
        if (next.adopt) return true;
        // Paused for a mode change (before or while waiting): it goes on here, under the mode.
        if (this.modes.goalPausedForMode && !this.aborted) {
            next.text = modeSwitched(this.cliSession.mode());
            next.queued = undefined;
            return true;
        }
        // Nothing else to go on with: the user looks at its plan.
        const answer = plan && (await this.plans.reviewPlan(plan));
        if (!answer) return false;
        next.text = answer.text;
        next.request = answer.request;
        next.queued = undefined;
        return true;
    }

    /** The next turn is for messages sent while the last one worked. */
    private async withMessages(next: NextTurn, messages: SteerMessage[]) {
        // The user's words name skills; a watch's events (others' words, such as a PR comment) come after and don't.
        const typed = messages.filter((x) => !this.sink.fromWake?.(x.text));
        const woke = messages.filter((x) => this.sink.fromWake?.(x.text));
        next.queued = [...typed, ...woke];
        next.text = joined(next.queued);
        // What was attached to the user's messages goes with them.
        next.images = imagesOf(next.queued);
        // Nor does what a UserPromptSubmit hook added after them: what's scanned ends before the first.
        // (One with only an image has no words: joined leaves it out of the text, so it's left out here too.)
        const said = typed.map((x) => x.text).filter(Boolean);
        const cut = said.findIndex((x) => (this.sink.requestOf?.(x) ?? x) !== x);
        const words = cut < 0 ? said : [...said.slice(0, cut), this.sink.requestOf!(said[cut]!)!];
        next.request = words.length ? words.join("\n\n") : undefined;
        next.after = next.request === undefined ? "" : next.text.slice(next.request.length);
        // The goal active: Codex starts its next turn as this one ends, and the messages go into that one
        // (a turn started here as well would run beside it).
        const own = this.plans.goal?.status === "active" ? await this.plans.nextGoalTurn(GOAL_TURN_GRACE_MS, false) : undefined;
        if (own) {
            next.adopt = own;
            next.pending = next.queued;
        }
    }

    /** The run is over, whichever way: the goal is left waiting, Codex is stopped, and what it never took is kept. */
    private async stopCodex(stopSteering: (() => void) | undefined) {
        // Ended with the goal still active (an error, Codex gone): it waits for the user, not for Codex.
        await this.pausing;
        // Paused for a mode change that no turn took up: shown as it is.
        if (this.modes.goalPausedForMode) {
            this.modes.goalPauseOver();
            this.sink.emit({ type: "goal", goal: this.plans.goal ?? null });
        }
        if (this.threadId && this.plans.goal?.status === "active") await withTimeout(this.rpc.request("thread/goal/set", { threadId: this.threadId, status: "paused" }), 2000, "").catch(() => {});
        this.requests.clearQuestions();
        stopSteering?.();
        this.t.signal.removeEventListener("abort", this.onAbort);
        if (this.abortTimer) clearTimeout(this.abortTimer);
        this.modes.close();
        await this.rpc.proc.stop(1000);
        this.requests.close();
        // Steers Codex hadn't taken by then never will be (its turn's end may not have come: it was stopped).
        this.steers.steersDropped();
        // Settled once Codex is gone (its pending requests fail): nothing records a prompt after the turn's end.
        await this.steers.steering;
        // Recorded as sent but never taken (the turn failed or was stopped): saved for the next turn.
        const unsent = this.steers.takeUnsteered();
        if (unsent) this.sink.undelivered?.(unsent);
    }

    /** What the run came to, with everything it left open ended. */
    private outcome(): BackendResult {
        this.stream.close();
        this.agents.stop();
        const text = this.stream.texts.join("\n\n");
        const answer = answerOf(this.stream.answer) || undefined;
        const notSent = this.promptDelivery === "unsent" || this.promptDelivery === "refused";
        if (this.aborted) return { reason: "aborted", text, answer, actions: this.stream.actions, ...(notSent ? { refused: true } : {}) };
        if (this.failure) return { reason: "error", text, answer, actions: this.stream.actions, error: this.limitHit ? `${limitAccountLabel(this.def.id, this.t.accountId)}: usage limit reached. ${resetSentence(this.limits?.resetsAt, "Codex")} Choose another account with /account or the plan meter, then send again.` : this.failure, ...(this.limitHit ? { limit: limitStopOf(this.limits, this.limits?.resetsAt) } : {}), ...(notSent ? { refused: true } : {}) };
        return { reason: "done", text, answer, actions: this.stream.actions };
    }

    /** What thread/start (`fresh`), thread/resume or thread/fork says of the thread it opened (threadId). */
    protected noteThread(r: any, fresh = false) {
        const id = this.threadId!;
        if (typeof r?.model === "string") this.threadModels.set(id, r.model);
        if (typeof r?.reasoningEffort === "string") this.threadEfforts.set(id, r.reasoningEffort);
        // A Codex that doesn't say (0.177 does): it may be, so the next turn/start says which mode it is.
        if (r?.collaborationMode?.mode === "plan" || (!fresh && r?.collaborationMode === undefined)) this.plans.planThreads.add(id);
        else this.plans.planThreads.delete(id);
    }

    protected async readLimits() {
        const revision = this.limitUpdates.revision;
        const read = ++this.limitUpdates.reads;
        const at = Date.now();
        try {
            const report = await withTimeout(this.rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true }), 10_000, "Codex did not report plan limits");
            if (revision !== this.limitUpdates.revision || read < this.limitUpdates.acceptedRead) return;
            const parsed = parseCodexRateLimits(report, { at, accountId: this.t.accountId ?? "default" });
            if (parsed) {
                this.limitUpdates.acceptedRead = read;
                // A read is all of the account's limits.
                this.noteLimits(parsed.limits, parsed.partial, !parsed.partial);
            }
        } catch {
            // Older CLIs may only push updates, or have no limits to report.
        }
    }

    protected noteLimits(limits: PlanLimits, partial: boolean, full = false) {
        this.limits = mergeLimits(this.limits, limits, partial, full);
        this.cliSession.limits?.(limits, partial, full);
    }

    protected fail(error: any, fallback: string) {
        this.failure = redact(String(error?.message ?? fallback));
        if (error?.codexErrorInfo !== "usageLimitExceeded" || this.limitHit) return;
        this.limitHit = true;
        this.limitUpdates.revision++;
        this.noteLimits(limitStopReport(this.def.id, this.t.accountId ?? "default"), true);
    }

    /**
     * Cavvy's skills registered (skills/extraRoots/set), then all the
     * skills Codex has; Codex's own are listed for the menus. Undefined when
     * this Codex can't take them (they're pasted in instead).
     */
    protected async nativeSkills(t: BackendTurn): Promise<CodexSkill[] | undefined> {
        // A project's own skills only where the user trusted it (the session's list may come from implicit trust): those are pasted in.
        const folder = skillFolder((t.skills ?? []).filter((s) => t.trusted || s.source !== "project"));
        try {
            // Every turn, an empty list too: Cavvy's skills are the session's as they are now.
            await withTimeout(this.rpc.request("skills/extraRoots/set", { extraRoots: folder ? [join(folder, "skills")] : [] }, t.signal), 10_000, "Codex didn't answer skills/extraRoots/set");
            const r: any = await withTimeout(this.rpc.request("skills/list", { cwds: [t.cwd] }, t.signal), 10_000, "Codex didn't answer skills/list");
            const listed: CodexSkill[] = (Array.isArray(r?.data) ? r.data : []).flatMap((e: any) => (Array.isArray(e?.skills) ? e.skills : [])).filter((x: any) => typeof x?.name === "string" && typeof x?.path === "string");
            const { skills, own } = codexSkills(listed, t.skills ?? [], folder);
            this.sink.emit({ type: "cli_commands", provider: this.def.id, names: own.map((n) => n.toLowerCase()) });
            return skills;
        } catch (e) {
            if (t.signal.aborted || this.aborted) throw e;
            return t.skills?.length ? undefined : [];
        }
    }

    protected input(text: string, images: BackendTurn["images"]): unknown[] {
        const out: unknown[] = [];
        if (text) out.push({ type: "text", text, text_elements: [] });
        for (const i of images) out.push({ type: "image", url: `data:${i.mediaType};base64,${i.data}` });
        return out;
    }

    /** Start something that ends with turn/completed (or thread/compacted), and wait for that. */
    protected async waitFor(start: () => Promise<void>) {
        const done = new Promise<void>((resolve) => (this.turnDone = resolve));
        this.status = undefined;
        await start();
        // Interrupted while the turn was being started.
        if (this.aborted && this.turnId) this.modes.interrupt();
        // The mode changed while it was being started (modeChanged had no turn to stop yet).
        else this.modes.restartIfStale();
        await Promise.race([done, this.rpc.done]);
        this.turnDone = undefined;
        if (this.requests.asking && this.status === "completed" && !this.aborted) await this.requests.finishQuestions();
        // A command's PostToolUse hooks finish before the turn does (Codex can end it right after the command).
        if (this.requests.runningHooks) await this.requests.finishHooks();
        this.modes.adopted = false;
        if (!this.status && !this.aborted && !this.failure) this.failure = `Codex stopped before the turn finished${cliMessage(this.rpc.proc.stderr()) ? `: ${cliMessage(this.rpc.proc.stderr())}` : ""}`;
    }

    protected onNotification(method: string, raw: unknown) {
        const event = decodeNotification(method, raw);
        if (event) return this.dispatch(event);
        const id = badPatch(method, raw);
        if (id) this.requests.invalidatePatch(id);
    }

    protected dispatch(event: CodexNotification) {
        const { method, params: p } = event;
        const thread = this.track(event);
        if (method === "thread/tokenUsage/updated") return this.onUsage(p);
        // Codex streams its sub-agents' threads (and its reviewer's) on the same connection. Its
        // reviewer's verdicts are about any thread's action; everything else is that thread's own.
        if (thread && this.threadId && thread !== this.threadId && !ANY_THREAD.has(method)) return this.agents.onSubThread(event, thread);
        switch (method) {
            case "turn/started":
                this.retries = 1;
                this.sink.emit({ type: "request_start" });
                if (p.turn.id !== this.turnId) this.plans.started(p.turn.id);
                break;
            case "thread/goal/updated":
                this.plans.setGoal(p.goal);
                break;
            case "thread/goal/cleared":
                this.plans.setGoal(null);
                break;
            case "item/autoApprovalReview/completed":
            case "guardianWarning":
                return this.requests.review(event);
            case "item/started":
                if (p.item.type === "plan") return this.plans.planStarted(p.item);
                if (p.item.type === "userMessage") this.steers.steerTaken(p.item);
                this.onItemStarted(p.item);
                break;
            case "item/completed":
                if (p.item.type === "plan") return this.plans.planPresented(p.item, p.turnId ?? this.turnId ?? "");
                if (p.item.type === "userMessage") this.steers.steerTaken(p.item);
                this.onItemCompleted(p.item, p.turnId);
                break;
            case "turn/completed":
                // What was steered into it that it never took goes with the next turn.
                this.steers.steersDropped(p.turn.id);
                this.modes.completed(p.turn.id, p.turn.status, p.turn.error);
                if (this.turnId && p.turn.id !== this.turnId) break;
                this.status = p.turn.status;
                if (p.turn.status === "failed") this.fail(p.turn.error, "Codex reported a failed turn");
                this.turnDone?.();
                break;
            case "thread/compacted":
                this.sink.emit({ type: "notice", level: "info", message: "Codex compacted its context.", data: { compacted: true } });
                // One Cavvy asked for (compact) runs the hooks itself.
                if (!this.compacting && this.requests.hooked("PostCompact")) void this.cliSession.hooks!("PostCompact", { trigger: "auto", compact_summary: "" });
                this.status ??= "completed";
                this.turnDone?.();
                break;
            case "error":
                if (p.willRetry) this.sink.emit({ type: "retry", attempt: (this.retries = codexAttempt(p.error) ?? this.retries), delayMs: 0, reason: redact(codexRetryReason(p.error)) });
                else this.fail(p.error, "Codex reported an error");
                break;
            case "warning":
            case "configWarning":
            case "deprecationNotice": {
                const msg = codexWarning(p);
                if (msg) this.sink.emit({ type: "notice", level: "info", message: `Codex: ${msg}`, data: cliNotice(this.def.id, "info", msg) });
                break;
            }
            case "model/rerouted":
                this.sink.emit({ type: "notice", level: "info", message: `Codex switched models: ${String(p.reason ?? p.toModel ?? "").trim() || "rerouted"}` });
                break;
            case "account/rateLimits/updated": {
                this.limitUpdates.revision++;
                const parsed = parseCodexRateLimits(p, { update: true, accountId: this.t.accountId ?? "default" });
                if (parsed) this.noteLimits(parsed.limits, parsed.partial);
                const reached = codexReachedType(p.rateLimits);
                if (reached && !this.limitNoted) {
                    this.limitNoted = true;
                    // On credits it isn't a stop: the turn goes on, and it costs.
                    const credits = creditsNote(this.limits);
                    this.sink.emit({ type: "notice", level: "warn", message: `${limitAccountLabel(this.def.id, this.t.accountId)}: usage limit reached (${reached})${credits}. ${resetSentence(this.limits?.resetsAt, "Codex")}`, data: { source: this.def.id, limit: limitNotice(this.def.id, this.t.accountId, this.limits, { credits: Boolean(credits) }) } });
                }
                break;
            }
            default:
                this.stream.delta(event);
        }
    }

    private track({ method, params: p }: CodexNotification) {
        const thread = typeof p?.threadId === "string" ? p.threadId : undefined;
        if (method === "hook/completed" && this.requests.nativeHooks && codexHookFailed(p)) {
            // Codex goes on with a call whose hook didn't run: the turn stops instead.
            this.sink.emit({ type: "notice", level: "error", message: "Your PreToolUse hooks couldn't run for a Codex tool call, so the turn was stopped." });
            this.modes.interrupt(this.requests.origin(p));
        }
        if (method === "thread/started" && p.thread.model !== undefined) this.threadModels.set(p.thread.id, p.thread.model);
        const modelThread = thread ?? this.threadId;
        if (method === "model/rerouted" && typeof p?.toModel === "string" && modelThread) {
            const turn = typeof p.turnId === "string" ? p.turnId : this.turnId;
            if (turn) this.turnModels.set(`${modelThread}/${turn}`, p.toModel);
        }
        if (method === "turn/started" || method === "turn/completed") this.modes.turnState(thread ?? this.threadId, p?.turn?.id, method === "turn/started" ? "active" : "ended");
        if (method === "turn/started") {
            this.turnsSeen.add(p.turn.id);
            const model = modelThread && this.threadModels.get(modelThread);
            const key = `${modelThread}/${p.turn.id}`;
            if (model && !this.turnModels.has(key)) this.turnModels.set(key, model);
        }
        return thread;
    }

    /**
     * A thread's token usage. Codex reports a thread's running total and
     * its last response's, and reports them again without new spend (on
     * thread/resume, with the earlier turn's id; when a compaction starts;
     * seen with 0.163): a report counts only when the total moved, or, the
     * thread's first here, when it's for a turn that started on this
     * connection. A sub-agent's spend counts too, but not toward the main
     * thread's context.
     */
    protected onUsage(p: UsageReport) {
        const thread = p.threadId;
        const u = p.tokenUsage;
        const key = thread ?? this.threadId ?? "";
        const { total, last } = u;
        const before = this.totals.get(key);
        if (total) this.totals.set(key, total);
        let spent: Tokens | undefined;
        if (before && total) {
            if (TOKEN_FIELDS.every((k) => total[k] === before[k])) return;
            spent = minus(total, before) ?? last;
        } else {
            if (typeof p.turnId === "string" && !this.turnsSeen.has(p.turnId)) return;
            spent = last;
        }
        if (!spent) return;
        const model = this.turnModels.get(`${key}/${p.turnId}`) ?? this.threadModels.get(key);
        const usage: Usage = {
            inputTokens: Math.max(0, spent.inputTokens - spent.cachedInputTokens),
            outputTokens: spent.outputTokens,
            cacheReadTokens: spent.cachedInputTokens,
            cacheWriteTokens: spent.cacheWriteInputTokens,
            reasoningTokens: spent.reasoningOutputTokens,
            // A ChatGPT plan isn't billed per token; with an API key the price isn't known here.
            cost: this.billedToPlan ? 0 : undefined,
            billing: this.billedToPlan ? "plan" : "api",
            resolvedModel: model ? `${this.def.id}:${model}` : undefined,
        };
        const main = !thread || !this.threadId || thread === this.threadId;
        if (main) {
            const context = last ? last.inputTokens + last.outputTokens : undefined;
            this.cliSession.usage(usage, { contextTokens: context, contextWindow: typeof u.modelContextWindow === "number" ? u.modelContextWindow : undefined });
            return;
        }
        this.cliSession.usage(usage, {});
        // Counted above: what the sub-agent's chip shows (kept until it's known whose thread this is).
        const shown: AgentEvent = { type: "usage", usage, cost: { usd: 0, estimated: true, unknown: !this.billedToPlan }, contextTokens: 0, displayOnly: true };
        this.agents.usage(thread, shown);
    }

    /** Build MCP overrides for every turn from CLI config/provenance, or return an error if unsafe to start. */
    protected async mcpOverrides(cwd: string, readOnly: boolean, reservedName?: string | string[]) {
        try {
            const r = codexMcpOverrides(await this.rpc.request("config/read", { cwd, includeLayers: true }), readOnly, reservedName);
            if (r.missingProvenance) this.sink.emit({ type: "notice", level: "warn", message: "Codex did not identify its config layers; all configured MCP servers are disabled for this turn, plugins included." });
            return r;
        } catch (e) {
            if (this.aborted) throw e;
            // Errors from the CLI can contain server secrets; never echo them.
            return "Codex didn't list its MCP servers safely, so this turn cannot run: unapproved servers could not be turned off.";
        }
    }

}
