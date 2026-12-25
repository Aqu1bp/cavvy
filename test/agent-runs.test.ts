// A sub-agent retries only its current reply and stops with the process that owned it.
import { expect, test } from "bun:test";
import type { SessionState } from "../src/server/protocol";
import type { SessionView } from "../src/server/timeline";
import { isolate } from "./helpers/isolate";

isolate();
const { AgentRuns } = await import("../src/server/agent-runs");
const { applyOp } = await import("../src/server/timeline");

test("a retry discards partial text and a lost process ends the run with the last complete reply", () => {
    const view: SessionView = { state: {} as SessionState, turns: [], agents: [] };
    const runs = new AgentRuns({
        agents: () => view.agents, agent: () => undefined, model: () => undefined, turnId: () => "turn",
        toolTurn: (id) => id === "task" ? "turn" : undefined,
        blockIn: () => ({ t: "tool", name: "Task", title: "Search", status: "running", id: "task" }),
        op: (o) => applyOp(view, o), newId: () => "text", jobOf: () => ({}), noteShell() {}, noteMade() {},
        keepToolImages: () => [], stoppedByUser() {}, backendTurn: () => false, liveOnly() {}, syncAgent() {}, forgetBlocks() {}, syncTurn() {},
    });
    runs.event("missing", "Search", { type: "text", text: "no call" });
    expect(view.agents).toHaveLength(0);
    runs.event("task", "Search", { type: "text", text: "kept" });
    runs.event("task", "Search", { type: "request_start" });
    runs.event("task", "Search", { type: "text", text: " partial" });
    runs.event("task", "Search", { type: "starts_over" });
    expect(view.agents[0]!.blocks).toEqual([{ t: "text", id: "text", text: "kept" }]);
    expect(runs.openText("task")).toBe("text");
    runs.endAgentsGone([{ id: "a", kind: "agent", status: "stopped", toolUseId: "task", lost: true, label: "Search", provider: "codex", stoppable: false, startedAt: 1 }]);
    expect(view.agents[0]).toMatchObject({ report: "kept", status: "stopped" });
    expect(runs.openText("task")).toBeUndefined();
});
