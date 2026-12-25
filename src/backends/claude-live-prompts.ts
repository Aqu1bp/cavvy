// Prompts Claude Code may still answer, including those withdrawn on Esc.

import { randomUUID } from "crypto";
import type { AgentEvent, TurnEndReason } from "../agent/agent";
import { redact } from "../util/redact";
import { describeBackground } from "./claude-items";
import type { CliTurn, LiveTurnConfig } from "./claude-live";
import { ClaudeLiveSteering } from "./claude-live-steering";
import type { ClaudeLiveTasks } from "./claude-live-tasks";
import { type ClaudeControl, type ClaudeFields, type ClaudeResponse, claudeIds, claudeText, liveTiming, mediaBlocks } from "./claude-protocol";
import type { JsonLinesProcess } from "./cli";
import { liveDebug } from "./live/debug";
import { PromptRefused } from "./live/session";
import type { CliEventSink, TurnInput } from "./live/types";
import type { BackendTurn, SteerMessage } from "./types";

/**
 * The message Esc sends in place of the turn it stops when no message of the user's is waiting: a command Claude
 * Code answers itself, with no model call. `/effort` with no level only prints how to use it (one line) and
 * changes nothing; `/cost` works too but prints the account's usage. Probed on 2.1.304 as the send_now carrier
 * (test/fixtures/protocol/claude-q2-b-sendnow-effort.jsonl): the turn stopped, the background Agent finished.
 */
export const CARRIER_COMMAND = "/effort";

export interface PromptInfo {
    /** Cavvy turn it belongs to (its own uuid for a prompt; the turn it steers for a steering message). */
    ref: string;
    kind: "prompt" | "steer" | "carrier";
    state: "sent" | "queued" | "started" | "done" | "cancelled";
    /**
     * command_lifecycle said it started: it's in Claude Code's transcript. A "cancelled" after that doesn't mean it
     * was dropped (2.1.304 says it of a prompt whose turn was stopped: claude-2.1.304-sendnow-effort.jsonl).
     */
    taken?: boolean;
    /**
     * command_lifecycle said cancelled before it started: Claude Code dropped it. Final: a withdrawal goes by it,
     * whatever its answer says, or when none came (withdrawSteers).
     */
    dropped?: boolean;
    /** A steering message's messages as the host drained them: handed back (TurnSink.undelivered) if Claude Code drops it untaken. */
    parts?: SteerMessage[];
    onQueued?: () => void;
    /** It started, or never will. */
    onSettled?: () => void;
}

type PromptTurn = Omit<LiveTurnConfig, "t"> & { t: Pick<BackendTurn, "signal"> };

interface PromptHost {
    readonly def: { name: string };
    readonly proc: Pick<JsonLinesProcess, "send" | "kill" | "hasExited">;
    readonly cur?: CliTurn;
    readonly ended: boolean;
    readonly sessionId?: string;
    readonly sendNowCap: boolean;
    readonly midTurnInput: boolean;
    readonly events: CliEventSink;
    readonly control: ClaudeControl;
    readonly tasks: Pick<ClaudeLiveTasks, "runningAgents" | "escStoppedByUser" | "due" | "stillDue">;
    turn(): PromptTurn;
    emit(e: AgentEvent): void;
    autocompact(uuid: string): void;
    attach(): Promise<void>;
}

export class ClaudeLivePrompts {
    private prompts = new Map<string, PromptInfo>();
    /** Each Cavvy turn's prompts not answered yet. */
    private outstanding = new Map<string, Set<string>>();
    /** Each Cavvy turn's prompts answered so far. */
    private answeredBy = new Map<string, string[]>();
    /** Cavvy turns being interrupted. */
    private stopping = new Set<string>();
    /**
     * Prompts Esc withdraws or withdrew before Claude Code started them: stopped if it starts one anyway. In from before
     * the withdrawal is asked for until Claude Code says it dropped it (or it starts), with its record, which outlives its
     * turn here: what Claude Code says of it after the turn's end is still read (onLifecycle).
     */
    private withdrawn = new Map<string, PromptInfo>();
    /** Esc's withdrawals of messages to steer with, under way: no prompt goes before they're done (settled). */
    private cleaning = new Set<Promise<void>>();
    /** Stopped for a message Claude Code wouldn't withdraw (withdrawKept): it takes no more prompts. */
    private retired = false;
    /**
     * Cavvy turns Esc stopped after Claude Code took their prompt, before its system/init (#424): stopped as that
     * comes (startTurn).
     */
    private stopOnStart = new Set<string>();
    /** Cavvy turns Esc is withdrawing steering messages of (how many withdrawals): their end waits for it (withdrawing). */
    private withdrawals = new Map<string, number>();
    /** The end of each of those that came meanwhile (endTurn's arguments). */
    private endsAfterWithdrawal = new Map<string, [ref: string, reason: TurnEndReason, error?: string, limit?: { resetsAt?: number; window?: string }, refused?: boolean]>();
    /** The prompt command_lifecycle said started, before its system/init. */
    private startedUuid?: string;

    readonly steering: ClaudeLiveSteering;

    constructor(private readonly host: PromptHost) {
        this.steering = new ClaudeLiveSteering({
            turn: host.turn,
            get midTurnInput() { return host.midTurnInput; },
            get ended() { return host.ended; },
            get cur() { return host.cur; },
            stopping: (ref) => this.stopping.has(ref),
            prepare: (ref) => {
                if (!this.outstanding.has(ref)) this.outstanding.set(ref, new Set());
                return this.outstanding.get(ref)!.size;
            },
            outstanding: (ref) => this.outstanding.has(ref),
            track: (uuid, p) => {
                const pending = this.outstanding.get(p.ref)!;
                this.prompts.set(uuid, p);
                pending.add(uuid);
                return () => {
                    this.prompts.delete(uuid);
                    pending.delete(uuid);
                };
            },
            waiting: (ref) => [...(this.outstanding.get(ref) ?? [])].some((id) => {
                const s = this.prompts.get(id)?.state;
                return s === "sent" || s === "queued";
            }),
            sendUser: (uuid, content, synthetic, priority) => this.sendUser(uuid, content, synthetic, priority),
            endTurn: (ref, reason) => this.endTurn(ref, reason),
        });
    }

    retire() {
        this.retired = true;
    }

    isStopping(ref: string): boolean {
        return this.stopping.has(ref);
    }

    stopAtStart(ref: string): boolean {
        return this.stopOnStart.delete(ref);
    }

    async prompt(input: TurnInput): Promise<{ ref: string }> {
        // Nothing is written until sendUser: a failure up to there never reached Claude Code.
        try {
            await this.host.attach();
        } catch (e) {
            throw new PromptRefused(e instanceof Error ? e.message : String(e));
        }
        if (!(await this.settled()) || this.host.ended) throw new PromptRefused(`${this.host.def.name} has exited`);
        if (this.host.turn().t.signal.aborted) throw new PromptRefused("Stopped before sending the prompt.");
        const uuid = randomUUID();
        const context = this.host.turn().context;
        // The text goes last: Claude Code reads a /command only from the last block (what's before it goes along with it).
        const content = [...mediaBlocks(input.images, input.documents ?? []), ...(context ? [{ type: "text", text: context }] : []), { type: "text", text: input.text }];
        if (/^\s*\/autocompact\b/i.test(input.text)) this.host.autocompact(uuid);
        this.prompts.set(uuid, { ref: uuid, kind: "prompt", state: "sent" });
        this.outstanding.set(uuid, new Set([uuid]));
        this.answeredBy.set(uuid, []);
        // Publish the ref immediately, so Esc and streamed output don't wait on a large attachment's pipe.
        void this.sendUser(uuid, content, input.synthetic).then((sent) => {
            if (sent || this.host.proc.hasExited || this.prompts.get(uuid)?.state !== "sent") return;
            this.retired = true;
            this.endTurn(uuid, "error", `${this.host.def.name} closed its input before the prompt could be sent.`, undefined, true);
        });
        liveDebug("claude", "prompt", { uuid, chars: input.text.length, images: input.images.length });
        return { ref: uuid };
    }

    /**
     * Once what Esc withdrew is settled: each message confirmed dropped or taken, or the process stopped for one that
     * isn't (withdrawKept). Whether this process can take a prompt (LiveCliSession.prepare starts a new one if not).
     */
    async settled(): Promise<boolean> {
        while (this.cleaning.size) await Promise.all(this.cleaning);
        return !this.retired;
    }

    /** Esc's withdrawal of messages to steer with: prompts wait for it (settled). */
    private cleanup(work: Promise<void>): Promise<void> {
        const done: Promise<void> = work
            .then(() => this.withdrawnRunEnded())
            .catch((e) => liveDebug("claude", "withdrawal failed", { error: redact((e as Error).message) }))
            .finally(() => void this.cleaning.delete(done));
        this.cleaning.add(done);
        return done;
    }

    /**
     * Until no message Esc withdrew is one Claude Code started as a turn of its own (taken, still in `withdrawn` till
     * that turn's result): startTurn stops it with an interrupt the next prompt mustn't meet. Or the process ended;
     * still running past the wait, it's stopped (settled then says it can't take a prompt).
     */
    private async withdrawnRunEnded(): Promise<void> {
        const deadline = Date.now() + liveTiming.controlMs;
        const running = () => [...this.withdrawn.values()].some((p) => p.taken);
        while (!this.host.ended && Date.now() < deadline && running()) await Bun.sleep(50);
        if (this.host.ended || this.retired || !running()) return;
        liveDebug("claude", "withdrawn message's turn not over after Esc: stopping Claude Code");
        this.host.emit({ type: "notice", level: "warn", message: `${this.host.def.name} didn't stop a message sent to steer the turn you stopped, which it had started, so its process was stopped, with its background work.` });
        this.retired = true;
        await this.host.proc.kill();
    }

    /**
     * Esc on a turn (a prompt's, or an adopted wake's). Never sent when the turn isn't the one Claude Code runs:
     * a prompt it hasn't started is withdrawn instead (unstartedPrompt); one already answered is left alone.
     */
    async interrupt(ref: string): Promise<void> {
        this.stopping.add(ref);
        if (this.host.cur?.ref !== ref) {
            const waiting = [...this.prompts.entries()].filter(([, p]) => p.ref === ref && (p.state === "sent" || p.state === "queued"));
            liveDebug("claude", "interrupt: not running", { ref, waiting: waiting.length, held: this.steering.held(ref) });
            if (!waiting.length) {
                // Its turn is over, held open only while messages to steer with are taken: it ends stopped, and they don't go.
                if (this.steering.release(ref)) this.endTurn(ref, "aborted");
                return;
            }
            const own = waiting.find(([uuid, p]) => uuid === ref && p.kind === "prompt");
            if (own) return this.unstartedPrompt(ref, own[1]);
            // Steering messages still to come as a turn of their own (the turn they were for has ended): withdrawn, and
            // the turn ends here. Its prompt reached Claude Code before them. Those it says it dropped, the next turn is told of.
            const cfg = this.host.turn();
            for (const [, p] of waiting) p.state = "cancelled";
            return this.cleanup(
                this.withdrawing(ref, async () => {
                    const unsure = await this.withdrawSteers(waiting, cfg);
                    this.endTurn(ref, "aborted");
                    await this.withdrawKept(ref, undefined, unsure, cfg);
                }),
            );
        }
        // Messages written to steer it that Claude Code hasn't taken yet: an interrupt keeps them, to run after it
        // (2.1.310: claude-steer-immediate.jsonl, case d). Withdrawn first; the next turn is told of them.
        const untaken = [...this.prompts.entries()].filter(([, p]) => p.ref === ref && p.kind === "steer" && !p.taken && (p.state === "sent" || p.state === "queued"));
        return untaken.length ? this.cleanup(this.withdrawing(ref, () => this.stopRunning(ref, untaken))) : this.stopRunning(ref, untaken);
    }

    /**
     * Esc's withdrawal of a turn's steering messages (`work`): the turn doesn't end before it's settled, so every one
     * Claude Code dropped is handed back (TurnSink.undelivered) before the run is over, and nothing the user sends
     * next is stored before it. Bounded: its controls time out (withdrawMs, controlMs), and one Claude Code won't drop
     * has its process stopped (withdrawKept).
     */
    private async withdrawing(ref: string, work: () => Promise<void>): Promise<void> {
        this.withdrawals.set(ref, (this.withdrawals.get(ref) ?? 0) + 1);
        try {
            await work();
        } finally {
            const left = (this.withdrawals.get(ref) ?? 1) - 1;
            if (left) this.withdrawals.set(ref, left);
            else {
                this.withdrawals.delete(ref);
                const end = this.endsAfterWithdrawal.get(ref);
                this.endsAfterWithdrawal.delete(ref);
                if (end) this.endTurn(...end);
            }
        }
    }

    /** Esc on the turn Claude Code runs, after withdrawing the messages to steer it that it hasn't taken (`untaken`). */
    private async stopRunning(ref: string, untaken: [string, PromptInfo][]): Promise<void> {
        const cfg = this.host.turn();
        let unsure: [string, PromptInfo][] = [];
        if (untaken.length) {
            unsure = await this.withdrawSteers(untaken, cfg);
            // Its turn ended meanwhile: stopped as one that isn't running is, and what Claude Code may still have is
            // withdrawn again (or its process stopped).
            if (this.host.cur?.ref !== ref) {
                await this.interrupt(ref);
                return this.withdrawKept(ref, undefined, unsure, cfg);
            }
        }
        if (this.host.sendNowCap && this.host.tasks.runningAgents().length) {
            const r = await this.sendNow(ref);
            if (r === "stopped" || this.host.cur?.ref !== ref) return this.withdrawKept(ref, undefined, unsure, cfg);
            liveDebug("claude", "interrupt: send_now didn't stop it", { ref, r });
        }
        if (this.host.cur?.ref !== ref) return this.withdrawKept(ref, undefined, unsure, cfg);
        const left = this.host.tasks.runningAgents();
        if (left.length) {
            // A plain interrupt stops the background sub-agents too (Claude Code 2.1.304): the user's Esc stopped them.
            for (const t of left) this.host.tasks.escStoppedByUser(t.id);
            const what = describeBackground(left.map((t) => ({ agent: true, label: t.label })));
            const why = this.host.sendNowCap ? "Claude Code couldn't stop the turn on its own" : "this Claude Code version can't stop a turn without them";
            this.host.emit({ type: "notice", level: "warn", message: `Stopped ${what} when you pressed Esc (${why}). ${left.length === 1 ? "It won't" : "They won't"} report back. Background commands and monitors keep running.` });
        }
        liveDebug("claude", "interrupt", { ref, agents: left.length });
        const stopped = this.host.control({ subtype: "interrupt" }).then((r) => this.withdrawKept(ref, r, unsure, cfg));
        // Esc's withdrawal lasts until what the interrupt kept is settled too.
        if (untaken.length) await stopped;
    }

    /**
     * Esc on a turn whose prompt Claude Code hasn't begun a turn for (no system/init yet). Whether its session has the
     * prompt decides how the turn ends (#424):
     * - taken (command_lifecycle said it started, or it's too late to withdraw it: cancel_async_message answered
     *   `cancelled: false`): it's in Claude Code's transcript, and the system/init naming its session is on its way.
     *   The turn is stopped as that comes (startTurn) and ends with its result, as one stopped after its start does,
     *   so its session is known and the prompt counts as delivered. Ended here instead, it would leave the prompt
     *   in a session Cavvy doesn't know of, and the next prompt would bring it again as context;
     * - dropped (`cancelled: true`, or its lifecycle said cancelled, not started: onLifecycle, at once, whenever the
     *   answer comes): never in its transcript, so the turn ends refused (LiveTurnResult.refused), and the prompt goes
     *   again with the next;
     * - not known (no answer, an older Claude Code): withdrawn as before, stopped unseen if it starts after all,
     *   and counted as delivered.
     */
    private async unstartedPrompt(ref: string, p: PromptInfo): Promise<void> {
        this.stopOnStart.add(ref);
        if (p.taken) {
            liveDebug("claude", "interrupt: taken, stopping it as it starts", { ref });
            return;
        }
        const r = await this.host.control({ subtype: "cancel_async_message", message_uuid: ref });
        const cancelled: unknown = r?.subtype === "success" ? r.response?.cancelled : undefined;
        liveDebug("claude", "interrupt: withdraw", { ref, cancelled, state: p.state });
        // Its turn started meanwhile (and is being stopped), or ended (Claude Code exited, or its lifecycle said it
        // dropped the prompt: onLifecycle).
        if (!this.stopOnStart.has(ref) || this.host.cur?.ref === ref || p.state === "started" || p.state === "done") return;
        // Taken meanwhile (started): stopped as its turn starts, whatever the answer.
        if (p.taken) return;
        if (cancelled === true) return this.endWithdrawn(ref, p, true);
        if (cancelled !== false) this.endWithdrawn(ref, p, false);
    }

    /**
     * A turn Esc withdrew the prompt of (unstartedPrompt) ends: refused when Claude Code said it dropped the prompt;
     * otherwise (not known) delivered, and the prompt is stopped unseen if it starts after all.
     */
    private endWithdrawn(ref: string, p: PromptInfo, dropped: boolean) {
        this.stopOnStart.delete(ref);
        p.state = "cancelled";
        if (!dropped) this.withdrawn.set(ref, p);
        this.endTurn(ref, "aborted", undefined, undefined, dropped);
    }

    /** Send the carrier in place of the running turn, and ask for it at once: how Claude Code answered. */
    private async sendNow(ref: string): Promise<string | undefined> {
        const uuid = this.sendCarrier();
        const p = this.prompts.get(uuid)!;
        const queued = await new Promise<boolean>((resolve) => {
            if (p.state !== "sent") return resolve(true);
            const timer = setTimeout(() => resolve(false), liveTiming.carrierQueuedMs);
            p.onQueued = () => {
                clearTimeout(timer);
                resolve(true);
            };
        });
        if (!queued || this.host.cur?.ref !== ref) {
            liveDebug("claude", "send_now: carrier not queued", { ref, uuid, queued });
            return undefined;
        }
        for (let attempt = 0; attempt < 2; attempt++) {
            const r = await this.host.control({ subtype: "interrupt", send_now: true, message_uuid: uuid });
            const said = r?.subtype === "success" ? claudeText(r.response?.send_now) ?? "" : undefined;
            liveDebug("claude", "send_now", { ref, uuid, said, attempt });
            if (said === "stopped") return said;
            // Taken without stopping the turn (it wasn't under way yet): once more, in a moment.
            if (said === "delivering" && attempt === 0 && this.host.cur?.ref === ref) {
                await Bun.sleep(300);
                continue;
            }
            return said;
        }
        return undefined;
    }

    /** CARRIER_COMMAND, whose turn is hidden. */
    private sendCarrier(): string {
        const uuid = randomUUID();
        this.prompts.set(uuid, { ref: uuid, kind: "carrier", state: "sent" });
        void this.sendUser(uuid, [{ type: "text", text: CARRIER_COMMAND }]);
        liveDebug("claude", "carrier", { uuid });
        return uuid;
    }

    /**
     * Steering messages Claude Code hasn't taken, withdrawn (cancel_async_message, which 2.1.310 does for a queued
     * one: claude-steer-immediate.jsonl, case d). In `withdrawn` before it's asked, so one that starts a turn
     * meanwhile, even once its own turn has ended, is stopped unseen (startTurn), never taken for a wake. Those it
     * says it dropped (its answer, or its lifecycle, which is final) are handed back, once, for the next turn. The
     * rest, which it may still run and haven't started, are returned, and stay in `withdrawn`.
     */
    private async withdrawSteers(list: [string, PromptInfo][], cfg: PromptTurn): Promise<[string, PromptInfo][]> {
        for (const [uuid, p] of list) this.withdrawn.set(uuid, p);
        const answers = await Promise.all(list.map(([uuid]) => this.host.control({ subtype: "cancel_async_message", message_uuid: uuid }, liveTiming.withdrawMs)));
        const dropped: SteerMessage[] = [];
        const unsure: [string, PromptInfo][] = [];
        list.forEach(([uuid, p], i) => {
            const r = answers[i];
            if (!p.dropped && (r?.subtype !== "success" || r.response?.cancelled !== true)) {
                // Taken meanwhile: in the turn, which the interrupt stops, or stopped as it started (startTurn).
                if (!p.taken) unsure.push([uuid, p]);
                return;
            }
            p.state = "cancelled";
            this.withdrawn.delete(uuid);
            this.outstanding.get(p.ref)?.delete(uuid);
            dropped.push(...(p.parts ?? []));
            p.parts = undefined;
        });
        liveDebug("claude", "steering withdrawn", { asked: list.length, dropped: dropped.length, unsure: unsure.length });
        if (dropped.length) cfg.undelivered?.(dropped);
        return unsure;
    }

    /**
     * After Esc's interrupt (`r`, its answer): steering messages of the turn's Claude Code still has (its answer's
     * still_queued) or didn't say it dropped would run after the stop (claude-steer-immediate.jsonl, case d), as a
     * turn nobody asked for. Withdrawn again; one it still doesn't drop, and hasn't started (startTurn stops that one),
     * Claude Code is stopped for, so it never runs. It counts as delivered (Claude Code may have it): not sent again.
     */
    private async withdrawKept(ref: string, r: ClaudeResponse | undefined, unsure: [string, PromptInfo][], cfg: PromptTurn) {
        const queued: unknown[] | undefined = Array.isArray(r?.response?.still_queued) ? r.response.still_queued : undefined;
        const kept = queued ? unsure.filter(([uuid]) => queued.includes(uuid)) : unsure;
        for (const uuid of queued ?? []) {
            const p = typeof uuid === "string" ? this.prompts.get(uuid) : undefined;
            if (p?.kind === "steer" && p.ref === ref && !kept.some(([u]) => u === uuid)) kept.push([uuid as string, p]);
        }
        if (!kept.length) return;
        const left = (await this.withdrawSteers(kept, cfg)).filter(([uuid]) => this.withdrawn.has(uuid));
        if (!left.length || this.host.ended) return;
        liveDebug("claude", "steering kept after Esc: stopping Claude Code", { ref, left: left.length });
        this.host.emit({ type: "notice", level: "warn", message: `${this.host.def.name} didn't withdraw a message sent to steer the turn you stopped, so its process was stopped before it could run it, with its background work.` });
        this.retired = true;
        await this.host.proc.kill();
    }

    onLifecycle(m: ClaudeFields) {
        const uuid = claudeText(m.command_uuid) ?? "";
        // One being withdrawn is followed past its turn's end.
        const p = this.prompts.get(uuid) ?? this.withdrawn.get(uuid);
        if (!p) return;
        // Dropped before it started: it won't start, and that's final (withdrawSteers).
        if (m.state === "cancelled" && !p.taken) {
            p.dropped = true;
            this.withdrawn.delete(uuid);
        }
        if (m.state === "started" || m.state === "cancelled") p.onSettled?.();
        switch (m.state) {
            case "queued":
                if (p.state === "sent") p.state = "queued";
                p.onQueued?.();
                p.onQueued = undefined;
                break;
            case "started":
                this.startedUuid = uuid;
                p.taken = true;
                // A steering message taken into the turn that runs (with a call's result), its own or another (a wake
                // Claude Code started as it was written): answered with it, whether or not its result names it
                // (2.1.310's doesn't name a synthetic one: claude-synthetic-steer.jsonl).
                if (p.kind === "steer" && this.host.cur && this.host.cur.kind !== "hidden" && (p.state === "sent" || p.state === "queued")) {
                    p.state = "started";
                    // In the turn: Esc's interrupt stops it with that, nothing to withdraw.
                    this.withdrawn.delete(uuid);
                }
                break;
            case "completed":
                // Taken into a turn not its own: over now (that turn's result may not name it), and so may its own turn be.
                if (p.kind === "steer" && this.host.cur?.ref !== p.ref && p.state === "started") {
                    p.state = "done";
                    this.outstanding.get(p.ref)?.delete(uuid);
                    this.settleWaiting(p.ref);
                }
                break;
            case "cancelled":
                // Claude Code dropped it (the turn it waited for was stopped, or it was withdrawn).
                if (p.state === "sent" || p.state === "queued") {
                    // Esc withdrew the turn's own prompt (unstartedPrompt), and it never started: never in its
                    // transcript, so refused now, whenever the withdrawal's answer comes (#435 review).
                    if (uuid === p.ref && p.kind === "prompt" && this.stopOnStart.has(uuid) && !p.taken) return this.endWithdrawn(uuid, p, true);
                    p.state = "cancelled";
                    this.settleWaiting(p.ref);
                }
                break;
        }
    }

    /** Which prompts of ours a system/init or result names. */
    private ours(m: ClaudeFields): string[] {
        return [m.user_message_uuid, ...claudeIds(m.user_message_uuids)].filter((x): x is string => typeof x === "string" && this.prompts.has(x));
    }

    /** A prompt started after Esc withdrew it: stopped (sparing the sub-agents) without showing it. */
    async interruptHidden() {
        const ref = this.host.cur?.ref;
        if (!ref) return;
        if (this.host.sendNowCap && this.host.tasks.runningAgents().length) {
            const r = await this.sendNow(ref);
            if (r === "stopped" || this.host.cur?.ref !== ref) return;
        }
        if (this.host.cur?.ref === ref) void this.host.control({ subtype: "interrupt" });
    }

    /** False when it didn't go: Claude Code's stdin is gone (known once the write is done: JsonLinesProcess.send). */
    /** `priority` "now": taken at once, cutting what the model is writing (see steerOnce). */
    private sendUser(uuid: string, content: unknown[], synthetic = false, priority?: "now"): Promise<boolean> {
        return this.host.proc.send({ type: "user", uuid, message: { role: "user", content }, parent_tool_use_id: null, session_id: this.host.sessionId ?? "", ...(synthetic ? { isSynthetic: true } : {}), ...(priority ? { priority } : {}) });
    }

    /** Match the start before changing the current turn. */
    begin(m: ClaudeFields, namesPrompts: boolean): { withdrawn: string } | { uuids: string[] } {
        const named = claudeIds(m.user_message_uuids);
        // Withdrawn on Esc but started anyway: stopped now, as Esc would have, and not shown.
        const withdrawn = named.find((u: string) => this.withdrawn.has(u)) ?? (this.startedUuid && this.withdrawn.has(this.startedUuid) ? this.startedUuid : undefined);
        if (withdrawn) {
            this.startedUuid = undefined;
            return { withdrawn };
        }
        let uuids = this.ours(m);
        // An older Claude Code names none: the one command_lifecycle said started, else the oldest still waiting, unless a report is due.
        if (!uuids.length && !Array.isArray(m.user_message_uuids) && !namesPrompts) {
            const started = this.startedUuid && this.prompts.has(this.startedUuid) ? this.startedUuid : undefined;
            const waiting = [...this.prompts.entries()].find(([, p]) => p.state === "sent" || p.state === "queued")?.[0];
            const pick = started ?? (this.host.tasks.due ? undefined : waiting);
            if (pick) uuids = [pick];
        }
        this.startedUuid = undefined;
        for (const u of uuids) this.prompts.get(u)!.state = "started";
        return { uuids };
    }

    first(uuids: string[]): Pick<PromptInfo, "kind" | "ref"> | undefined {
        return uuids.length ? this.prompts.get(uuids[0]!) : undefined;
    }

    hiddenEnded(turn: CliTurn, ids: string[]) {
        for (const id of [turn.ref, ...ids]) {
            // Over, with any other withdrawn message it took (withdrawnRunEnded no longer waits for them).
            this.withdrawn.delete(id);
            const p = this.prompts.get(id);
            if (p) p.state = "done";
        }
    }

    failWaiting(m: ClaudeFields, failure: string | undefined): boolean {
        const waiting = [...this.prompts.entries()].find(([, p]) => p.kind === "prompt" && (p.state === "sent" || p.state === "queued"));
        liveDebug("claude", "result with no turn", { subtype: m.subtype, waiting: waiting?.[0] });
        if (!waiting) return false;
        waiting[1].state = "done";
        this.endTurn(waiting[1].ref, "error", failure ?? `${this.host.def.name} ended the turn with ${claudeText(m.subtype) ?? "an unknown result"}`);
        return true;
    }

    stillWaiting(turn: CliTurn, ids: string[], goesOn: boolean): boolean {
        const ref = turn.ref;
        const answered = this.answeredBy.get(ref) ?? [];
        const pending = this.outstanding.get(ref);
        if (pending) {
            const named = ids.filter((id) => pending.has(id));
            // An older Claude Code names none for a prompt's turn: it answered them all. A wake's result names none
            // (no message of the user's started it): what was steered into it comes as a turn of its own after.
            for (const id of named.length || ids.length || turn.kind !== "user" ? named : [...pending]) {
                pending.delete(id);
                answered.push(id);
                const p = this.prompts.get(id);
                if (p) p.state = "done";
            }
            // Taken into this turn and not named by its result (a synthetic one): answered with it all the same.
            for (const id of [...pending]) {
                const p = this.prompts.get(id);
                if (p?.kind !== "steer" || p.state !== "started") continue;
                pending.delete(id);
                p.state = "done";
            }
        } else answered.push(...ids);
        this.answeredBy.set(ref, answered);
        // A steering message written as its own turn ended, or a prompt written while Claude Code ran a turn of its own
        // (2.1.316 takes it into that turn, whose result names it), answered in another turn: its own has nothing more
        // to wait for.
        for (const id of ids) {
            const p = this.prompts.get(id);
            if (!p || p.ref === ref || p.kind === "carrier" || p.state === "done" || p.state === "cancelled") continue;
            p.state = "done";
            this.outstanding.get(p.ref)?.delete(id);
            if (p.kind === "prompt") this.answeredBy.set(p.ref, [...(this.answeredBy.get(p.ref) ?? []), id]);
            this.settleWaiting(p.ref);
        }
        // A steering message Claude Code runs as a turn of its own after this one: still this Cavvy turn.
        const left = [...(pending ?? [])].filter((id) => {
            const s = this.prompts.get(id)?.state;
            return s === "sent" || s === "queued";
        });
        if (left.length && goesOn) {
            liveDebug("claude", "turn: result, steering still to come", { ref, left });
            return true;
        }
        return false;
    }

    /** Cavvy turn is over: once only. `refused`: its prompt never reached Claude Code's session (unstartedPrompt). */
    endTurn(ref: string, reason: TurnEndReason, error?: string, limit?: { resetsAt?: number; window?: string }, refused = false) {
        // Esc is withdrawing its steering messages: it ends once that's settled (withdrawing), as it ends now.
        if (this.withdrawals.has(ref)) {
            if (this.endsAfterWithdrawal.has(ref)) return;
            this.endsAfterWithdrawal.set(ref, [ref, reason, error, limit, refused]);
            // Claude Code has ended it: the stop was answered, and what's left is bounded (withdrawing).
            this.host.events({ t: "turn_ending", ref });
            return;
        }
        this.stopOnStart.delete(ref);
        this.steering.release(ref);
        const answers = this.answeredBy.get(ref) ?? [ref];
        for (const id of this.outstanding.get(ref) ?? []) {
            const p = this.prompts.get(id);
            // Steering messages it never took: Claude Code drops them with the turn (cancelled), or runs them later as a turn of their own.
            if (p && (p.state === "sent" || p.state === "queued")) p.state = "cancelled";
        }
        this.outstanding.delete(ref);
        this.answeredBy.delete(ref);
        this.stopping.delete(ref);
        for (const [id, p] of this.prompts) if (p.ref === ref && (p.state === "done" || p.state === "cancelled" || p.state === "started")) this.prompts.delete(id);
        liveDebug("claude", "turn: ended", { ref, reason, ...(error === undefined ? {} : { error: redact(error) }) });
        this.host.events({ t: "turn_ended", ref, answers: answers.length ? answers : [ref], reason, ...(error ? { error } : {}), ...(limit ? { limit } : {}), ...(refused ? { refused } : {}) });
        this.host.tasks.stillDue();
    }

    /** A steering message dropped while its turn waited for it: the turn ends once nothing else is to come. */
    private settleWaiting(ref: string) {
        if (this.host.cur?.ref === ref) return;
        const pending = this.outstanding.get(ref);
        if (!pending) return;
        const left = [...pending].filter((id) => {
            const s = this.prompts.get(id)?.state;
            return s === "sent" || s === "queued" || s === "started";
        });
        if (!left.length && (this.answeredBy.get(ref)?.length ?? 0) > 0) this.endTurn(ref, this.stopping.has(ref) ? "aborted" : "done");
    }
}
