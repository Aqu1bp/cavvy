// A reply of Claude Code's as it's written: the events of its stream, in both ways Cavvy runs it.
import type { AgentEvent } from "../agent/agent";
import { toCavvy } from "./claude-items";
import { claudeRecord, type ClaudeFields } from "./claude-protocol";

export class ClaudeDeltas {
    /** Content block index → tool_use id, for streamed input. */
    private readonly tools = new Map<number, string>();

    /** What it shows; nothing for one there's nothing to read in. */
    event(e: ClaudeFields): AgentEvent | undefined {
        if (e.type === "message_start") return { type: "request_start" };
        if (e.type === "content_block_start") {
            const block = claudeRecord(e.content_block);
            if (block?.type !== "tool_use" || typeof block.id !== "string" || !block.id || typeof block.name !== "string" || typeof e.index !== "number") return undefined;
            this.tools.set(e.index, block.id);
            // Under Cavvy's name from the start (Agent is a sub-agent's Task), as its call will be.
            return { type: "tool_call_start", id: block.id, name: toCavvy(block.name, {}).name };
        }
        if (e.type !== "content_block_delta") return undefined;
        const d = claudeRecord(e.delta) ?? {};
        if (d.type === "text_delta" && typeof d.text === "string" && d.text) return { type: "text", text: d.text };
        if (d.type === "thinking_delta" && typeof d.thinking === "string" && d.thinking) return { type: "thinking", text: d.thinking };
        if (d.type === "input_json_delta" && typeof d.partial_json === "string" && d.partial_json && typeof e.index === "number") {
            const id = this.tools.get(e.index);
            if (id) return { type: "tool_call_delta", id, partial: d.partial_json };
        }
        return undefined;
    }
}
