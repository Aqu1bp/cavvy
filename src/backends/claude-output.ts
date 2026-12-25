// The main agent's reply and calls, including the part to record just before a message steered in.

import type { ImagePart } from "../providers/types";
import type { ToolDisplay } from "../tools/types";
import type { TurnSink, BackendResult } from "./types";
import { answeredDisplay } from "../tools/meta-tools";
import { ClaudeDeltas } from "./claude-deltas";
import type { PendingTool } from "./claude-items";
import { claudeParent, claudeResults, type ClaudeFields } from "./claude-protocol";

export class ClaudeOutput {
    constructor(private sink: Pick<TurnSink, "emit">) {}

    private tools = new Map<string, PendingTool>();
    private readonly deltas = new ClaudeDeltas();
    private texts: string[] = [];
    readonly actions: string[] = [];
    /** The turn's own calls running now (tool_use to tool_result): a message then goes with their result, otherwise "now". */
    private inTool = new Set<string>();
    /** The reply being written (its assistant frame not in yet), and how much of it a steer's progress took. */
    private writing = "";
    private writingTaken = 0;
    /** Calls a steer's progress listed while they ran: not listed again when they end. */
    private listedEarly = new Set<string>();

    get text(): string {
        return this.texts.join("\n\n");
    }

    get inCall(): boolean {
        return this.inTool.size > 0;
    }

    endStep(m: ClaudeFields) {
        if (m.type === "user" && claudeParent(m) === null) for (const b of claudeResults(m)) this.inTool.delete(b.tool_use_id);
    }

    endTurn() {
        this.inTool.clear();
    }

    pending(id: string): PendingTool | undefined {
        return this.tools.get(id);
    }

    startTool(id: string, name: string, input: Record<string, unknown>, title: string, busy: boolean) {
        this.tools.set(id, { name, input, title, started: Date.now() });
        if (busy) this.inTool.add(id);
    }

    closeOpen(aborted: boolean) {
        for (const [id, p] of this.tools) this.endTool(id, p, aborted ? "Interrupted by user" : "Claude Code stopped before this finished.", true);
    }

    recordText(text: string) {
        // Its start went before a message steered in while it was written (progress): the rest goes after it.
        const rest = this.writingTaken && text.startsWith(this.writing.slice(0, this.writingTaken)) ? text.slice(this.writingTaken) : text;
        this.writing = "";
        this.writingTaken = 0;
        if (rest.trim()) this.texts.push(rest);
    }

    /**
     * What the run has said and done since the last of it was recorded, taken out. `inFlight`: for a message steered
     * in now, which Claude Code takes after them: with the words of the reply being written and the calls running.
     */
    progress(inFlight = false): BackendResult {
        if (inFlight) {
            const words = this.writing.slice(this.writingTaken);
            if (words.trim()) this.texts.push(words);
            this.writingTaken = this.writing.length;
            for (const id of this.inTool) {
                const p = this.tools.get(id);
                if (!p || this.listedEarly.has(id)) continue;
                this.listedEarly.add(id);
                this.actions.push(p.title);
            }
        }
        return { reason: "done", text: this.texts.splice(0).join("\n\n"), actions: this.actions.splice(0) };
    }

    onStreamEvent(e: ClaudeFields) {
        if (e.type === "message_start") {
            this.writing = "";
            this.writingTaken = 0;
        }
        const event = this.deltas.event(e);
        if (event?.type === "text") this.writing += event.text;
        if (event) this.sink.emit(event);
    }

    endTool(id: string, p: PendingTool, content: string, isError: boolean, display?: ToolDisplay, images?: ImagePart[]) {
        this.tools.delete(id);
        if (p.answered && !isError) display = answeredDisplay(p.answered);
        if (!this.listedEarly.delete(id)) this.actions.push(p.title);
        this.sink.emit({ type: "tool_end", call: { type: "tool_call", id, name: p.name, input: p.input }, result: { content, isError, display, ...(images?.length ? { images } : {}) }, durationMs: Date.now() - p.started });
    }
}
