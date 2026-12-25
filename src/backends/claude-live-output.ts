// What a turn shows, including the calls that stay open while a sub-agent runs.

import type { AgentEvent } from "../agent/agent";
import type { ImagePart } from "../providers/types";
import { answeredDisplay } from "../tools/meta-tools";
import type { ToolDisplay } from "../tools/types";
import { ClaudeDeltas } from "./claude-deltas";
import { claudeWorktreeMove, resultDisplay, resultImages, resultText, titleFor, toCavvy, type PendingTool } from "./claude-items";
import type { CliTurn } from "./claude-live";
import type { ClaudeLiveSteering } from "./claude-live-steering";
import type { ClaudeLiveTasks } from "./claude-live-tasks";
import type { ClaudeLiveUsage } from "./claude-live-usage";
import { type ClaudeFields, claudeBlocks, claudeRecord, claudeResults } from "./claude-protocol";
import type { CliEventSink } from "./live/types";
import type { BackendTurn } from "./types";

interface OutputHost {
    readonly cur?: CliTurn;
    readonly def: { id: string; name: string };
    readonly cfg: Pick<BackendTurn, "cwd" | "model">;
    readonly events: CliEventSink;
    readonly tasks: Pick<ClaudeLiveTasks, "finishTool" | "ofBackground" | "onAssistant" | "toolStarted" | "toolResult">;
    readonly usage: Pick<ClaudeLiveUsage, "assistant">;
    readonly steering: Pick<ClaudeLiveSteering, "toolStarted" | "toolEnded">;
}

export class ClaudeLiveOutput {
    // What Claude Code runs, across turns (a background sub-agent's call outlives its turn).
    private tools = new Map<string, PendingTool>();
    private readonly deltas = new ClaudeDeltas();

    constructor(private readonly host: OutputHost) {}

    tool(id: string) {
        return this.tools.get(id);
    }

    finish(stopped: boolean) {
        // Its own calls that never got a result are over (not a background sub-agent's launch: that ends with it), and a
        // sub-agent working under one in the foreground with it: a skill's says nothing more once its turn is stopped.
        for (const [id, p] of this.tools) {
            if (!this.host.tasks.finishTool(id, stopped)) continue;
            this.endTool(id, p, stopped ? "Interrupted by user" : `${this.host.def.name} stopped before this finished.`, true);
        }
    }

    /** An event of the turn running now (a hidden one shows nothing); between turns, the session's. */
    emit(e: AgentEvent) {
        if (this.host.cur?.kind === "hidden") {
            // The carrier's own steps show nothing. Background work's (a sub-agent's steps, report and end, its launch
            // call's end) isn't the carrier's: the session's, as between turns.
            if (this.host.tasks.ofBackground(e)) this.host.events({ t: "turn_event", event: e });
            return;
        }
        this.host.events({ t: "turn_event", ...(this.host.cur ? { ref: this.host.cur.ref } : {}), event: e });
    }

    /** A refused request, even between turns or while the carrier runs. */
    refused(message: string) {
        const event = { type: "notice", level: "warn", message } as const;
        if (this.host.cur?.kind === "hidden") this.host.events({ t: "turn_event", event });
        else this.emit(event);
    }

    onStreamEvent(e: ClaudeFields) {
        const event = this.deltas.event(e);
        if (event) this.emit(event);
    }

    onAssistant(m: ClaudeFields) {
        const blocks = claudeBlocks(claudeRecord(m.message)?.content);
        if (this.host.tasks.onAssistant(m, blocks)) return;
        if (this.host.usage.assistant(m, blocks)) return;
        for (const b of blocks) {
            if (b.type === "text" && b.text.trim()) {
                this.emit({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: b.text }], provider: this.host.def.id, model: this.host.cfg.model.id } });
            } else if (b.type === "tool_use") {
                const { name, input } = toCavvy(b.name, b.input);
                const title = titleFor(name, input);
                this.tools.set(b.id, { name, input, title, started: Date.now() });
                if (this.host.cur) this.host.steering.toolStarted(b.id);
                this.host.tasks.toolStarted(b, input);
                this.emit({ type: "tool_start", call: { type: "tool_call", id: b.id, name, input }, title });
            }
        }
    }

    onToolResults(m: ClaudeFields): boolean {
        const blocks = claudeResults(m);
        for (const b of blocks) {
            const p = this.tools.get(b.tool_use_id);
            if (!p) continue;
            const content = this.host.tasks.toolResult(m, b, p, resultText(b.content), blocks.length === 1);
            if (content === undefined) continue;
            const structured = blocks.length === 1 && !b.is_error ? resultDisplay(p, m.tool_use_result, this.host.cfg.cwd) : undefined;
            this.endTool(b.tool_use_id, p, content, Boolean(b.is_error), structured, resultImages(b.content));
            const moved = blocks.length === 1 && !b.is_error ? claudeWorktreeMove(p.name, m.tool_use_result) : undefined;
            if (moved) this.host.events({ t: "cwd", cwd: moved });
        }
        for (const b of blocks) this.host.steering.toolEnded(b.tool_use_id);
        return blocks.length > 0;
    }

    endTool(id: string, p: PendingTool, content: string, isError: boolean, display?: ToolDisplay, images?: ImagePart[]) {
        this.tools.delete(id);
        if (p.answered && !isError) display = answeredDisplay(p.answered);
        this.emit({ type: "tool_end", call: { type: "tool_call", id, name: p.name, input: p.input }, result: { content, isError, display, ...(images?.length ? { images } : {}) }, durationMs: Date.now() - p.started });
    }
}
