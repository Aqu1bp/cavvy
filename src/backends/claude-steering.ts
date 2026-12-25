// Prompts on one Claude Code process, from the first send to the last acknowledgement or withdrawal.

import { formatSkill } from "../agent/skills";
import { claudePrompt } from "./native-skills";
import { type JsonLinesProcess, stopTiming } from "./cli";
import type { TurnSink, BackendResult, BackendTurn, SteerMessage } from "./types";
import type { ClaudeOutput } from "./claude-output";
import { type ClaudeControls, type ClaudeFields, claudeIds, claudeParent, claudeRecord, claudeResults, claudeText, liveTiming, requestId, mediaBlocks, claudeVersionAtLeast } from "./claude-protocol";

interface SteeringHost {
    sessionId(): string | undefined;
    finishing(): boolean;
    sending(): void;
    resetReason(): void;
}

export class ClaudeSteering {
    constructor(
        private proc: Pick<JsonLinesProcess, "send" | "kill" | "stop" | "exited" | "hasExited">,
        private controls: ClaudeControls,
        private sink: TurnSink,
        private output: Pick<ClaudeOutput, "progress" | "inCall">,
        private host: SteeringHost,
        private skills: BackendTurn["skills"],
        private skillNames: ReadonlyMap<string, string>,
    ) {}

    private aborted = false;

    /** The prompt has been sent. */
    private prompted = false;
    /** Verified UUID aggregation for mid-turn input (older CLIs keep between-turn delivery). */
    private midTurnInput = false;

    /** Prompts sent and not answered yet, by the uuid they were sent with (a result names the ones it answers). */
    private unanswered = new Set<string>();
    /**
     * Of those, the ones sent while a turn ran. No result names a synthetic one (a watch's events) Claude Code takes
     * into that turn (2.1.310, probe claude-synthetic-steer), but its command_lifecycle "completed" does, as it does a
     * plain one's (claude-steer-immediate, case a), whichever result names it, even one a "now" cut short. One that
     * starts a turn of its own instead is named by that turn's result too.
     */
    private sentMidTurn = new Set<string>();
    /**
     * Messages written to steer the turn that Claude Code hasn't taken yet (its command_lifecycle "started"), as the
     * host drained them: Esc withdraws them (withdrawUntaken).
     */
    private untaken = new Map<string, SteerMessage[]>();
    /** Of those, the ones Claude Code dropped (withdrawn on Esc): never in its session, so handed back (TurnSink.undelivered). */
    private withdrawnSteers: SteerMessage[] = [];
    /** Esc's withdrawal of them, under way: the interrupt (or the stop) follows it. */
    private withdrawing?: Promise<void>;
    /** A message to steer with came before Claude Code began the turn (it starts, or attaches Cavvy's tools): it goes once it has. */
    private steerWanted = false;

    /** Frames wait while a steer is recorded and written, so what came before it stays before it. */
    private gate?: Promise<void>;
    /** A message to steer with came while one was being delivered: another delivery follows it. */
    private steerAgain = false;
    /** A result has answered the run's prompts. */
    private answered = false;
    /** Claude Code is in a turn (from the prompt, or its own init, to the result). */
    private busy = false;

    private killTimer?: ReturnType<typeof setTimeout>;
    /** Esc's withdrawal is under way; the turn's result came meanwhile (nothing left to interrupt). */
    private withdrawPending = false;
    private resultIn = false;

    get stopped(): boolean {
        return this.aborted;
    }

    get sent(): boolean {
        return this.prompted;
    }

    get active(): boolean {
        return this.busy;
    }

    get pending(): boolean {
        return this.unanswered.size > 0;
    }

    get complete(): boolean {
        return this.answered;
    }

    get frameGate() {
        return this.gate;
    }

    get withdrawal() {
        return this.withdrawing;
    }

    get delivery() {
        return this.deliveryPending;
    }

    listen(signal: AbortSignal) {
        signal.addEventListener("abort", this.abort, { once: true });
        // A message to steer with goes to Claude Code as it's sent (see forwardQueued).
        return this.sink.onQueued?.(() => this.steerSoon());
    }

    unlisten(signal: AbortSignal) {
        signal.removeEventListener("abort", this.abort);
    }

    clearInterrupt() {
        if (this.killTimer) clearTimeout(this.killTimer);
    }

    private interrupt() {
        this.proc.send({ type: "control_request", request_id: requestId(), request: { subtype: "interrupt" } });
        // It answers an interrupt with a result; if it doesn't, stop it (SIGKILL if need be).
        this.killTimer = setTimeout(() => void this.proc.kill(), stopTiming.interruptMs);
    }

    private abort = () => {
        this.aborted = true;
        // Nothing to interrupt before the prompt is sent, or while Claude Code only waits on its background work.
        if (!this.prompted || (this.answered && !this.busy && !this.unanswered.size)) return void this.proc.kill();
        if (!this.untaken.size) return this.interrupt();
        // Messages written to steer it that it hasn't taken: an interrupt keeps them, to run after it (2.1.310:
        // claude-steer-immediate.jsonl, case d). Withdrawn first; one it may still have, it's stopped instead.
        // Its answers are read until it settles, the turn's result or not (the run ends after).
        this.withdrawPending = true;
        this.withdrawing = this.withdrawUntaken().then((all) => {
            this.withdrawPending = false;
            if (!all) return void this.proc.kill();
            // The turn is over, and no other began after it: the run ends, as it would have at its result.
            if (this.resultIn && !this.busy) return void this.proc.stop(1000);
            this.interrupt();
        });
    };

    returnWithdrawn() {
        // Written to steer it, and withdrawn (Esc) before Claude Code took them: the next turn is told of them. One it
        // may have kept (its withdrawal not confirmed: it was stopped) counts as delivered, so it never goes twice.
        const dropped = this.withdrawnSteers.splice(0);
        this.untaken.clear();
        if (dropped.length && this.aborted) this.sink.undelivered?.(dropped);
    }

    setVersion(version: unknown) {
        // 2.1.301's results acknowledge all folded input UUIDs, capped at 64.
        // Do not exceed that window or assume older producers aggregate them.
        this.midTurnInput = claudeVersionAtLeast(version, 301);
        if (!this.midTurnInput) this.sink.emit({ type: "notice", level: "info", message: "This Claude Code version has no verified mid-turn input acknowledgements. Queued messages will be delivered when its current turn ends." });
    }

    onLifecycle(m: ClaudeFields) {
        const parts = this.untaken.get(String(m.command_uuid));
        if (m.state === "queued" && parts) this.sink.steered?.(parts);
        if (m.state === "started" || m.state === "cancelled") {
            this.untaken.delete(String(m.command_uuid));
            if (parts) this.sink.steersRead?.(parts);
        }
        // Dropped (withdrawn on Esc): never in its session.
        if (m.state === "cancelled" && parts) this.withdrawnSteers.push(...parts);
        if (m.state === "completed" && this.sentMidTurn.delete(String(m.command_uuid))) this.unanswered.delete(String(m.command_uuid));
    }

    beginTurn() {
        // Each turn starts with one, a turn Claude Code takes itself (with background reports) too.
        this.busy = true;
    }

    deliverEarly() {
        // A message sent to steer with before it began: it goes now.
        if (this.steerWanted) {
            this.steerWanted = false;
            this.steerSoon();
        }
    }

    endTurn(m: ClaudeFields): boolean {
        this.busy = false;
        return this.answers(m);
    }

    /** Keep reading until Esc's withdrawals are answered, even if a result came first. */
    waitForWithdrawal(): boolean {
        if (this.aborted && this.withdrawPending) {
            this.resultIn = true;
            return true;
        }
        return false;
    }

    noteAnswer(ours: boolean) {
        if (ours && !this.unanswered.size) this.answered = true;
    }

    shouldDrain(m: ClaudeFields): boolean {
        return this.midTurnInput && this.unanswered.size < 64 && m.type === "user" && claudeParent(m) === null && claudeResults(m).length > 0;
    }

    /** `synthetic`: not the user's own words (see BackendTurn.synthetic), so Claude Code expands no @mentions in it. */
    /** False when it didn't go: stopping, or Claude Code's stdin is gone (known once the write is done: JsonLinesProcess.send). */
    async sendUser(content: unknown[], synthetic = false, o: { priority?: "now"; parts?: SteerMessage[] } = {}): Promise<boolean> {
        if (this.aborted || this.host.finishing()) return false;
        const wasBusy = this.busy;
        this.prompted = true;
        this.busy = true;
        this.host.sending();
        const uuid = crypto.randomUUID();
        this.unanswered.add(uuid);
        if (wasBusy) this.sentMidTurn.add(uuid);
        if (wasBusy && o.parts) this.untaken.set(uuid, o.parts);
        const sent = await this.proc.send({ type: "user", uuid, message: { role: "user", content }, parent_tool_use_id: null, session_id: this.host.sessionId() ?? "", ...(synthetic ? { isSynthetic: true } : {}), ...(o.priority ? { priority: o.priority } : {}) });
        // Not written: no answer to wait for.
        if (!sent) {
            this.unanswered.delete(uuid);
            this.untaken.delete(uuid);
            this.busy = wasBusy;
        }
        return sent;
    }

    /**
     * Whether a result answers prompts this run sent (they're answered now).
     * One for a turn Claude Code took itself (a background sub-agent's report,
     * or one its last run left behind) says so with its origin, and doesn't.
     * One that names none of them and has no such origin (an older Claude
     * Code, or a failure before the turn started) answers them all.
     */
    private answers(m: ClaudeFields): boolean {
        const ids = claudeIds([m.user_message_uuid, ...claudeIds(m.user_message_uuids)]).filter(Boolean);
        const from = claudeText(claudeRecord(m.origin)?.kind);
        if (ids.some((id) => this.unanswered.has(id))) {
            for (const id of ids) this.unanswered.delete(id);
            return true;
        }
        // A late/duplicate result naming other prompts cannot acknowledge a newer send.
        if (ids.length || (from !== undefined && from !== "human")) return false;
        this.unanswered.clear();
        return true;
    }

    /** Serialized with idle checks: snapshot/record the preceding output before the new user row. */
    private deliveryPending?: Promise<boolean>;

    /** `waiting`: Claude Code is between its turns, waiting only on background work (see BackendHost.drainWaiting). */
    deliverQueued(waiting = false): Promise<boolean> {
        return (this.deliveryPending ??= this.forward(waiting).finally(() => { this.deliveryPending = undefined; }));
    }

    private async forward(waiting: boolean): Promise<boolean> {
        // One at a time, in the order they were sent: the next goes once Claude Code has answered this one.
        const went = waiting ? await this.forwardWaiting() : "none";
        // One that couldn't be written: Claude Code takes nothing more, so nothing else is taken from the queue for it.
        return went === "none" ? this.forwardQueued() : went === "sent";
    }

    /** The user sent a message to steer with (TurnSink.onQueued): while Claude Code is in a turn, it goes now. */
    private steerSoon() {
        if (this.unanswered.size >= 64 || this.aborted || this.host.finishing()) return;
        // Not in its turn yet (starting up, or attaching Cavvy's tools): it goes as the turn starts (system/init).
        if (!this.busy || !this.midTurnInput) {
            this.steerWanted = true;
            return;
        }
        if (this.deliveryPending) {
            this.steerAgain = true;
            return;
        }
        void this.deliverQueued().finally(() => {
            if (!this.steerAgain) return;
            this.steerAgain = false;
            this.steerSoon();
        });
    }

    /**
     * Esc: messages written to steer the turn that Claude Code hasn't taken, withdrawn (cancel_async_message, which
     * 2.1.310 does for a queued one: claude-steer-immediate.jsonl, case d). Those it drops are handed back at the
     * run's end; whether it dropped each one it hadn't taken by then.
     */
    private async withdrawUntaken(): Promise<boolean> {
        const asked = [...this.untaken.keys()];
        const answers = await Promise.all(
            asked.map((uuid) => {
                const id = requestId();
                let timer: ReturnType<typeof setTimeout> | undefined;
                const answer = new Promise<ClaudeFields | undefined>((resolve) => {
                    timer = setTimeout(() => resolve(undefined), liveTiming.withdrawMs);
                    this.controls.set(id, resolve);
                });
                this.proc.send({ type: "control_request", request_id: id, request: { subtype: "cancel_async_message", message_uuid: uuid } });
                return Promise.race([answer, this.proc.exited.then(() => undefined)]).finally(() => {
                    clearTimeout(timer);
                    this.controls.delete(id);
                });
            }),
        );
        let all = true;
        asked.forEach((uuid, i) => {
            const parts = this.untaken.get(uuid);
            // Taken (started) or dropped (its lifecycle said cancelled) meanwhile.
            if (!parts) return;
            const r = answers[i];
            if (r?.subtype !== "success" || claudeRecord(r.response)?.cancelled !== true) return void (all = false);
            this.untaken.delete(uuid);
            this.withdrawnSteers.push(...parts);
        });
        return all;
    }

    /** The next message that waited for the turn's end: sent, taken but not written ("lost": handed back), or none there. */
    private async forwardWaiting(): Promise<"sent" | "lost" | "none"> {
        if (this.aborted || this.host.finishing() || !this.sink.drainWaiting) return "none";
        // Gone counts too: reading its output (what sets `finishing`) may itself be waiting on this message's hooks.
        const p = await this.sink.drainWaiting(() => this.output.progress(), () => !this.aborted && !this.host.finishing() && !this.proc.hasExited);
        if (!p) return "none";
        if (this.aborted || this.host.finishing()) {
            // Not expected: nothing is awaited between its "go" (see AgentHost.drainWaiting) and here. Should
            // a stop land anyway, the next turn is told of it rather than it vanishing.
            this.sink.undelivered?.([{ text: p.text, images: p.images, documents: p.documents }]);
            return "lost";
        }
        this.host.resetReason();
        // As a prompt of the user's own is sent (runTurn): its $names read the same way, its images and PDFs first.
        const text = claudePrompt(p.text, p.request, this.skills ?? [], this.skillNames, formatSkill, p.requestAfter);
        if (await this.sendUser([...mediaBlocks(p.images, p.documents), ...(text ? [{ type: "text", text }] : [])])) return "sent";
        // Claude Code went away before taking it: it's in the transcript already, so the next turn is told of it.
        this.sink.undelivered?.([{ text: p.text, images: p.images, documents: p.documents }]);
        return "lost";
    }

    private async forwardQueued(): Promise<boolean> {
        if (this.aborted || this.host.finishing()) return false;
        // Their hooks run first: they're taken only if it can still send them. What came before them is recorded
        // before them, and nothing after it is read until they're written.
        let release: (() => void) | undefined;
        const hold = () => void (this.gate ??= new Promise<void>((r) => (release = r)));
        try {
            return await this.forwardQueuedNow(() => {
                hold();
                return this.output.progress(this.busy);
            }, hold);
        } finally {
            this.gate = undefined;
            release?.();
        }
    }

    /** `hold`: nothing more is read until they're written (forwardQueued lets go). */
    private async forwardQueuedNow(progress: () => BackendResult, hold: () => void): Promise<boolean> {
        const queued = await this.sink.drainQueued(progress, () => !this.aborted && !this.host.finishing());
        if (!queued.length) return false;
        if (this.aborted || this.host.finishing()) {
            // Stopped once they were taken (they're in the transcript): the next turn is told of them rather than them
            // vanishing. One with attachments isn't in it yet: it stays queued, to go as a prompt of its own.
            for (const m of queued) await m.settle?.(false);
            const told = queued.filter((m) => !m.settle);
            if (told.length) this.sink.undelivered?.(told);
            return false;
        }
        this.host.resetReason();
        // The user's messages as they typed them; a watch's events (others' words) apart, read as written.
        // One with attachments (settle) is the user's, whatever its words.
        const fromWake = (m: SteerMessage) => !m.settle && Boolean(this.sink.fromWake?.(m.text));
        const typed = queued.filter((m) => !fromWake(m));
        const woke = queued.filter(fromWake);
        // Their images and PDFs first, as a prompt's (runTurn); the text last.
        const media = typed.flatMap((m) => mediaBlocks(m.images, m.documents));
        // One with only images or files has no text block (the API refuses an empty one).
        const words = typed.map((m) => m.text).filter((t) => t).join("\n\n");
        // While a call runs, a plain message goes in with its result; otherwise "now" takes it at once, cutting what the
        // model is writing (Claude Code 2.1.310: test/fixtures/protocol/claude-steer-immediate.jsonl). A watch's events
        // never cut it off. Both buffered in order now; each known written (or not) once its write is done.
        const now = this.busy && !this.output.inCall;
        // One with attachments is recorded once it's written (settle): what Claude Code says to it is read after that.
        if (typed.some((m) => m.settle)) hold();
        const sending = typed.length ? this.sendUser([...media, ...(words ? [{ type: "text", text: words }] : [])], false, { priority: now ? "now" : undefined, parts: typed }) : Promise.resolve(false);
        const telling = woke.length ? this.sendUser([{ type: "text", text: woke.map((m) => m.text).join("\n\n") }], true, { parts: woke }) : Promise.resolve(false);
        const [sent, told] = await Promise.all([sending, telling]);
        // Written whole to its stdin, as text steers are: one with attachments is the host's to record now (and if
        // the write failed, Claude Code went away before taking it: it stays queued).
        for (const m of typed) await m.settle?.(sent);
        // The rest are in the transcript already: those that weren't written are for the next turn to tell of.
        const lost = [...(sent ? [] : typed.filter((m) => !m.settle)), ...(told ? [] : woke)];
        if (lost.length) this.sink.undelivered?.(lost);
        // Nothing written: nothing to wait for.
        return sent || told;
    }
}
