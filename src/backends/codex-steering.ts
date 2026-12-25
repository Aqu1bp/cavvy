// Messages sent while Codex works, until it takes them or the next turn does.

import type { CodexItem } from "./codex-protocol";
import { ControlTimeout } from "./live/requests";
import { liveDebug } from "./live/debug";
import { type TurnOutput } from "./codex-items";
import { type ImagePart } from "../providers/types";
import { type Rpc, clientMessageId, CodexNotSent } from "./codex-rpc";
import type { SteerMessage, BackendTurn, TurnSink, BackendResult } from "./types";
import type { CodexModes } from "./codex-modes";
import type { CodexPlans } from "./codex-plans";
import type { Origin } from "./codex-requests";

/** A steer still unanswered after its turn ended needn't hold up the next turn for the full request timeout. */
const STEER_END_GRACE_MS = 500;

/** Drained messages as one text: one with only an image (no words) adds none. */
export function joined(messages: readonly SteerMessage[]): string {
    return messages.map((m) => m.text).filter(Boolean).join("\n\n");
}

/** The images attached to drained messages, each message's own; Codex takes no PDFs (they're a note in the text). */
export function imagesOf(messages: readonly SteerMessage[] | undefined): ImagePart[] {
    return (messages ?? []).flatMap((m) => m.images);
}

interface PendingSteer {
    turnId: string;
    text: string;
    /** Not the user's words: a hook's, Cavvy's, a watch's events. */
    aside?: boolean;
    accepted?: () => void;
    read?: () => void;
    taken?: () => Promise<void>;
    dropped: () => Promise<void> | void;
    waiting?: AbortController;
    timer?: ReturnType<typeof setTimeout>;
}

interface SteeringHost {
    readonly aborted: boolean;
    input(text: string, images: BackendTurn["images"]): unknown[];
    readonly modes: Pick<CodexModes, "restartIfStale">;
    output(): TurnOutput;
    readonly plans: Pick<CodexPlans, "passPlan">;
    readonly rpc: Pick<Rpc, "request">;
    readonly sink: TurnSink;
    readonly status: string | undefined;
    readonly t: Pick<BackendTurn, "signal">;
    readonly threadId: string | undefined;
    readonly turnId: string | undefined;
}

export class CodexSteering {
    constructor(private readonly host: SteeringHost) {}

    /** What was drained last had a message that can't go into this run: it stays queued until the run ends (holdOver). */
    heldOver = false;
    /** What the user said when declining something, when it can't go into the running turn: it starts the next one. */
    private followUp?: string;
    private followUps = 0;
    /** Messages the user steered with, one after another (each waits for the one before). */
    steering: Promise<void> = Promise.resolve();
    /** Steered messages the turn ended before taking, each with what's attached to it: they start the next. */
    private unsteered: SteerMessage[] = [];
    /** One came while no turn was running (it was starting): steered once it is. */
    steerWaiting = false;
    /** Steers sent that Codex hasn't taken into their turn yet, by the clientUserMessageId each went with (steerTurn). */
    private pendingSteers = new Map<string, PendingSteer>();
    /** userMessage items that took a steer of ours (the last 64): its other event doesn't take another. */
    private takenItems = new Set<string>();

    /** What the turn has said and done so far, taken out: recorded before a message the user sent meanwhile. */
    progress(): BackendResult {
        const out = this.host.output();
        return { reason: "done", text: out.texts.splice(0).join("\n\n"), actions: out.actions.splice(0) };
    }

    /**
     * The user's messages to steer with, into the running turn. Taken from the
     * queue only while a turn is running (else its end takes them), and once
     * recorded; one Codex refuses (its turn had just ended, failed or was
     * stopped) starts the next turn.
     */
    steerQueued() {
        this.steering = this.steering.then(async () => {
            const turnId = this.host.turnId;
            this.steerWaiting = !turnId;
            if (this.host.aborted || !this.host.threadId || !turnId) return;
            const messages = await this.host.sink.drainQueued(() => this.progress());
            if (!messages.length) return;
            // Into a turn that runs as the mode says, or into its restart (also when it changed while draining).
            if (this.host.turnId !== turnId || this.host.modes.restartIfStale()) {
                // Each as it was queued, so the user's words, a hook's additions and a watch's events stay told apart.
                this.unsteered.push(...(await this.holdOver(messages)));
                return;
            }
            // With what's attached to them: turn/steer takes the same input items as turn/start (an image alone too).
            await this.steerTurn(turnId, this.host.input(joined(messages), imagesOf(messages)), joined(messages), {
                aside: messages.every((m) => this.host.sink.fromWake?.(m.text)),
                accepted: () => this.host.sink.steered?.(messages),
                read: () => this.host.sink.steersRead?.(messages),
                // Codex has it: one with attachments is the host's to record now.
                taken: async () => {
                    for (const m of messages) await m.settle?.(true);
                },
                // Refused, or dropped with its turn: each as it was queued, so the user's words and a watch's events stay told apart.
                dropped: async () => void this.unsteered.push(...(await this.holdOver(messages))),
            });
        }).catch(() => {});
    }

    /**
     * Steer the main thread's turn (turn/steer). Codex answers before it takes the input into the turn, and an interrupt
     * in between drops it without a word (seen with 0.163: an Esc sent with the steer, #438; unhindered, it took one 2 ms
     * after answering, a command still running). So it's delivered only once Codex takes it: its userMessage item, whose
     * clientId is the clientUserMessageId it went with (`taken`). Refused, or its turn over before that, it wasn't
     * (`dropped`, in the steering chain, so a turn's end waits for it). One or the other, once. Returns whether Codex
     * accepted it. A plan the turn wrote before it took the user's words is without them: it isn't asked about.
     */
    async steerTurn(turnId: string, input: unknown[], text: string, on: { aside?: boolean; accepted?: () => void; read?: () => void; taken?: () => Promise<void>; dropped: () => Promise<void> | void }): Promise<boolean> {
        const id = clientMessageId("steer");
        // Once the user item or the turn's end settles delivery, waiting for a lost acknowledgement
        // would hold up the next input, including the dropped message's own follow-up turn.
        const waiting = new AbortController();
        const signal = AbortSignal.any([waiting.signal, this.host.t.signal]);
        const pending: PendingSteer = { turnId, text, waiting, ...on };
        this.pendingSteers.set(id, pending);
        try {
            await this.host.rpc.request("turn/steer", { threadId: this.host.threadId, expectedTurnId: turnId, input, clientUserMessageId: id }, signal);
            this.steerAccepted(pending);
            return true;
        } catch (e) {
            // Esc stops waiting on the acknowledgement. The user item or turn end still decides delivery.
            if ((signal.aborted && !(e instanceof CodexNotSent)) || (e instanceof ControlTimeout && this.pendingSteers.has(id))) return true;
            if (this.pendingSteers.delete(id)) await on.dropped();
            return false;
        } finally {
            pending.waiting = undefined;
            clearTimeout(pending.timer);
        }
    }

    /** Codex has a steer: it answered, or its item came first. Told once; no answer in time isn't one. */
    private steerAccepted(s: PendingSteer) {
        const told = s.accepted;
        s.accepted = undefined;
        told?.();
    }

    /** Codex took input into a turn of the main thread (a userMessage item): the steer of ours it was is delivered. */
    steerTaken(item: CodexItem) {
        // Its item/started and item/completed: one item takes one steer, however many wait with the same words.
        const itemId = item.id || undefined;
        if (itemId !== undefined && this.takenItems.has(itemId)) return;
        let id: string | undefined = typeof item?.clientId === "string" && this.pendingSteers.has(item.clientId) ? item.clientId : undefined;
        if (!id && item?.clientId == null) {
            // A Codex that doesn't say whose it is: the first waiting with the same words.
            const text = (Array.isArray(item?.content) ? item.content : []).map((c: any) => (c?.type === "text" && typeof c.text === "string" ? c.text : "")).join("");
            if (text) id = [...this.pendingSteers].find(([, s]) => s.text === text)?.[0];
        }
        const s = id !== undefined ? this.pendingSteers.get(id) : undefined;
        if (!s) return;
        this.pendingSteers.delete(id!);
        s.waiting?.abort();
        if (itemId !== undefined) {
            this.takenItems.add(itemId);
            if (this.takenItems.size > 64) this.takenItems.delete(this.takenItems.keys().next().value!);
        }
        if (!s.aside) this.host.plans.passPlan(s.turnId);
        this.steerAccepted(s);
        // Its item is there as a request takes it (seen on 0.177: 3 ms after the call it waited for, or the words it cut).
        s.read?.();
        void s.taken?.().catch(() => {});
    }

    /** Steers Codex hadn't taken when their turn ended (`turnId`; none: any, as the run ends): they go with the next turn. */
    steersDropped(turnId?: string) {
        for (const [id, s] of [...this.pendingSteers]) {
            if (turnId !== undefined && s.turnId !== turnId) continue;
            this.pendingSteers.delete(id);
            // It goes with the next prompt, which may be this run's: neither unread now, nor by a late answer.
            s.accepted = undefined;
            s.read?.();
            // When the turn ends while Codex is still answering, let a late refusal or Esc win
            // before starting a replacement turn. No wait once it has answered or the run is over.
            if (s.waiting && turnId !== undefined) s.timer = setTimeout(() => s.waiting?.abort(), STEER_END_GRACE_MS);
            else s.waiting?.abort();
            liveDebug("codex", "steer dropped: its turn ended before Codex took it", { thread: this.host.threadId, turn: s.turnId });
            this.steering = this.steering.then(() => s.dropped()).catch(() => {});
        }
    }

    /**
     * Drained messages kept here for the next turn: not one with attachments, which stays the host's (queued, to go
     * as a prompt of its own) unless Codex took it in a turn/steer (SteerMessage.settle).
     */
    async holdOver(messages: SteerMessage[]): Promise<SteerMessage[]> {
        this.heldOver = messages.some((m) => m.settle);
        for (const m of messages) await m.settle?.(false);
        return messages.filter((m) => !m.settle);
    }

    /** Several hooks finishing after the turn all reach the next one. */
    private addFollowUp(text: string) {
        this.followUp = this.followUp ? `${this.followUp}\n\n${text}` : text;
    }

    /**
     * Add text to the running turn (turn/steer). The user's words start the
     * next turn if Codex refuses them or drops them (its turn ended or was
     * stopped before it took them, #438); Cavvy's own notes (followUp false) don't.
     * A sub-agent's turn is steered the same way (checked with 0.163), but
     * nothing starts another of its turns.
     */
    steer(text: string, followUp = true, from?: Origin, fromUser = false) {
        if (from) {
            if (from.turnId) void this.host.rpc.request("turn/steer", { threadId: from.thread, expectedTurnId: from.turnId, input: this.host.input(text, []) }).catch(() => {});
            return;
        }
        // The turn is over (a hook finishing after it): the next one takes it.
        if (!this.host.threadId || !this.host.turnId || this.host.status !== undefined) {
            if (followUp) this.addFollowUp(text);
            return;
        }
        // In the steering chain, so a turn that ends meanwhile waits to see whether Codex took it. Not taken, the
        // user's words go with the next turn, or the next prompt after a stop.
        const sent = this.steerTurn(this.host.turnId, this.host.input(text, []), text, {
            aside: !fromUser,
            // Stopped: kept for the next prompt. Otherwise a follow-up, which is capped like a hook's (a refused
            // decline's feedback would start turns without end).
            dropped: () => {
                if (!followUp) return;
                if (this.host.aborted) this.unsteered.push({ text, images: [], documents: [] });
                else this.addFollowUp(text);
            },
        });
        this.waitFor(sent);
    }

    waitFor(p: Promise<unknown>) {
        this.steering = this.steering.then(() => p).then(() => {});
    }

    /** Codex didn't take them: they start the next turn. */
    giveBack(messages: SteerMessage[]) {
        this.unsteered.push(...messages);
    }

    takeUnsteered() {
        return this.unsteered.length ? this.unsteered.splice(0) : undefined;
    }

    reset() {
        this.followUp = undefined;
        this.followUps = 0;
        this.steering = Promise.resolve();
        this.unsteered = [];
        this.steerWaiting = false;
    }

    takeFollowUp() {
        const followUp = this.followUp && this.followUps++ < 5 ? this.followUp : undefined;
        this.followUp = undefined;
        return followUp;
    }
}
