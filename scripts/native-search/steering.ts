// Only used in an isolated test session. A thought streams, a steer carries
// work forward, and a tool on the previous turn starts and finishes.
import type { SessionOp, ToolBlock, Turn } from "../../src/server/protocol";

export function steering(n: number) {
    const last = "reply", previous = "prev";
    const tool: ToolBlock = { id: "reading", t: "tool", name: "Read", title: "Read(src/main.ts)", input: { file_path: "src/main.ts" }, status: "running", startedAt: Date.now() };
    const state = (label: string): SessionOp => ({ op: "state", patch: { busy: true, activity: { label, since: Date.now() } } });
    const history = Array.from({ length: n - 1 }, (_, i): Turn => ({
        id: i === n - 2 ? previous : "turn-" + i,
        status: "done", prompt: { text: "Question " + i },
        blocks: [{ id: "text-" + i, t: "text", text: "Reply " + i }],
    }));
    const initial: Turn = { id: last, status: "running", prompt: { text: "Continue" }, blocks: [{ id: "thought", t: "thinking", text: "Start" }] };
    const label = "Checking the test report";
    return {
        reset: [{ op: "reset", turns: [...history, initial] }, state("Thinking")] satisfies SessionOp[],
        thought: (i: number): SessionOp[] => [{ op: "append", turnId: last, blockId: "thought", field: "text", text: "\nThinking step " + i }],
        steer: [{ op: "turn.patch", turnId: last, patch: { prompt: { text: "Continue", steered: true } } }, { op: "block.remove", turnId: last, blockId: "thought" }, state(label)] satisfies SessionOp[],
        tool: [{ op: "block", turnId: previous, block: tool }] satisfies SessionOp[],
        done: [{ op: "block.patch", turnId: previous, blockId: tool.id, patch: { status: "ok" } }] satisfies SessionOp[],
        finish: [{ op: "turn.patch", turnId: last, patch: { status: "done" } }, { op: "state", patch: { busy: false } }] satisfies SessionOp[],
        label, last, previous,
    };
}
