// Taking messages from the queue, in order with the output of the running turn.

import { randomUUID } from "crypto";
import type { TurnEndReason } from "../agent/agent";
import { redact } from "../util/redact";
import type { CliTurn, LiveTurnConfig } from "./claude-live";
import type { PromptInfo } from "./claude-live-prompts";
import { mediaBlocks } from "./claude-protocol";
import { liveDebug } from "./live/debug";

interface SteeringHost {
    turn(): Pick<LiveTurnConfig, "steer" | "steerWanted" | "undelivered" | "steered" | "steersRead">;
    readonly midTurnInput: boolean;
    readonly ended: boolean;
    readonly cur?: CliTurn;
    stopping(ref: string): boolean;
    prepare(ref: string): number;
    outstanding(ref: string): boolean;
    track(uuid: string, prompt: PromptInfo): () => void;
    waiting(ref: string): boolean;
    sendUser(uuid: string, content: unknown[], synthetic?: boolean, priority?: "now"): Promise<boolean>;
    endTurn(ref: string, reason: TurnEndReason): void;
}

export class ClaudeLiveSteering {
    constructor(private readonly host: SteeringHost) {}

    get writing() {
        return this.gate;
    }

    /**
     * The turn's own calls Claude Code is running (from their tool_use to their tool_result). A message written then
     * goes in with their result; one written while none runs goes "now", which cuts what the model is writing (2.1.310:
     * test/fixtures/protocol/claude-steer-immediate.jsonl). "now" while a call runs would end the turn after it instead.
     */
    private inTool = new Set<string>();
    /** Steering, one drain and write at a time, in the order asked for. */
    private steering: Promise<void> = Promise.resolve();
    /** Cavvy turns whose messages are being taken from the queue: the end of their turn waits for them (heldEnds). */
    private draining = new Set<string>();
    /** A turn's end that came while its messages were being taken: it ends once none were, or they continue it. */
    private heldEnds = new Map<string, TurnEndReason>();
    /** Frames wait while a steer is recorded and written, so what Claude Code said before it stays before it. */
    private gate?: Promise<void>;

    /**
     * The user sent a message to steer with (TurnSink.onQueued), or a step ended: what's queued goes to Claude Code
     * now, in order, one drain at a time. A turn of the user's that hasn't started yet takes it once it does.
     */
    steerSoon(): Promise<void> {
        const next = this.steering.then(() => this.steerOnce());
        this.steering = next.catch((e) => liveDebug("claude", "steer failed", { error: redact((e as Error).message) }));
        return this.steering;
    }

    /**
     * Messages the user sent while the turn runs, to Claude Code as they're sent, taken into the turn at its next step
     * (2.1.310: claude-steer-immediate.jsonl). While one of its calls runs, a plain message goes in with that call's
     * result (case a). Otherwise it goes "now", which cuts what the model is writing (its words so far kept) and runs
     * the message at once, as a turn of Claude Code's own that's still this one (cases b, f). A watch's events never
     * cut the model off: they wait for a step, or for the turn's end.
     */
    private async steerOnce() {
        const cfg = this.host.turn();
        const steer = cfg.steer;
        if (!steer || !this.host.midTurnInput || this.host.ended) return;
        const cur = this.host.cur;
        if (!cur || cur.kind === "hidden") {
            cfg.steerWanted = true;
            return;
        }
        cfg.steerWanted = false;
        const ref = cur.ref;
        if (this.host.stopping(ref)) return;
        // At most 64 unanswered at once, as many as a result names.
        if (this.host.prepare(ref) >= 64) return;
        let release: (() => void) | undefined;
        // What came before them is recorded before them: nothing after it is read until they're written.
        const recording = () => void (this.gate ??= new Promise<void>((r) => (release = r)));
        this.draining.add(ref);
        try {
            const taken = await steer({ live: () => !this.host.ended && !this.host.stopping(ref) && this.turnOn(ref), recording });
            if (!taken.length) return;
            if (this.host.ended || this.host.stopping(ref) || !this.turnOn(ref)) {
                // Stopped or gone once they were taken: those with attachments stay queued; the rest (in the transcript
                // already) the next turn is told of, rather than them vanishing.
                for (const m of taken) await m.settle?.(false);
                const told = taken.filter((m) => !m.settle).flatMap((m) => m.parts ?? []);
                if (told.length) cfg.undelivered?.(told);
                return;
            }
            // Into the turn that runs; when it ended meanwhile (its end held), Claude Code runs them as a turn of their own.
            const now = this.host.cur?.ref === ref && !this.inTool.size;
            // One with attachments is recorded once it's written (settle): what Claude Code says to it is read after that.
            if (taken.some((m) => m.settle)) recording();
            const writes = taken.map((m) => {
                const uuid = randomUUID();
                const parts = m.parts;
                const forget = this.host.track(uuid, { ref, kind: "steer", state: "sent", ...(parts ? { parts, onQueued: () => cfg.steered?.(parts), onSettled: () => cfg.steersRead?.(parts) } : {}) });
                const priority = now && !m.synthetic ? "now" : undefined;
                liveDebug("claude", "steer", { ref, uuid, priority, media: (m.images?.length ?? 0) + (m.documents?.length ?? 0) });
                // Their images and files first, as a prompt's; the text last (none when there are no words).
                const content = [...mediaBlocks(m.images ?? [], m.documents ?? []), ...(m.text ? [{ type: "text", text: m.text }] : [])];
                return this.host.sendUser(uuid, content, m.synthetic, priority).then((sent) => {
                    if (!sent) forget();
                    return sent;
                });
            });
            const sent = await Promise.all(writes);
            // Written whole to its stdin: one with attachments is the host's to record now; not, it stays queued.
            for (const [i, m] of taken.entries()) {
                if (m.settle) await m.settle(sent[i]!);
                else if (!sent[i] && m.parts) cfg.undelivered?.(m.parts);
            }
        } finally {
            this.draining.delete(ref);
            this.gate = undefined;
            release?.();
            this.endHeld(ref);
        }
    }

    /** Whether a Cavvy turn is still on: Claude Code runs it, or it waits for what's to come in it. */
    private turnOn(ref: string): boolean {
        return this.host.cur?.ref === ref || this.heldEnds.has(ref) || this.host.outstanding(ref);
    }

    /** A turn whose end was held while messages were taken: it ends now, unless they went (then they continue it). */
    private endHeld(ref: string) {
        const reason = this.heldEnds.get(ref);
        if (reason === undefined || this.draining.has(ref)) return;
        this.heldEnds.delete(ref);
        const left = this.host.waiting(ref);
        if (left) liveDebug("claude", "turn: result, steering written as it ended", { ref });
        else this.host.endTurn(ref, reason);
    }

    hold(ref: string, reason: TurnEndReason, goesOn: boolean): boolean {
        // Messages to steer it with are being taken from the queue as it ends: they'll continue it, or it ends then (endHeld).
        if (this.draining.has(ref) && goesOn) {
            liveDebug("claude", "turn: result while steering is taken", { ref });
            this.heldEnds.set(ref, reason);
            return true;
        }
        return false;
    }

    held(ref: string): boolean {
        return this.heldEnds.has(ref);
    }

    release(ref: string): boolean {
        return this.heldEnds.delete(ref);
    }

    toolStarted(id: string) {
        this.inTool.add(id);
    }

    toolEnded(id: string) {
        this.inTool.delete(id);
    }

    clearTools() {
        this.inTool.clear();
    }
}
