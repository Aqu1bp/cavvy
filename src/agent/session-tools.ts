// Session tools can outlive a turn, an Agent and its sub-agents. Their owner
// stops new work first and waits for cleanup alongside the last hooks.
import type { Message } from "../providers/types";
import { killAllShells } from "../tools/bash";
import type { ToolState } from "../tools/types";
import { resetToolState } from "./checkpoints";
import { stopWatchers } from "./wakes";

function leave(state: ToolState) {
    stopWatchers(state);
    state.secrets?.clear();
}

function releaseDevices(state: ToolState) {
    return Promise.all([state.browser?.dispose(), state.simulator?.dispose(), state.computer?.dispose()]);
}

/** Reuse a terminal's project and wake listeners, never its last session's tools. */
export function switchSessionTools(state: ToolState, messages: Message[]) {
    leave(state);
    state.wakes?.clear();
    resetToolState(state, messages);
    // Closing the old tabs can finish after the new session has opened its own.
    void releaseDevices(state).catch(() => undefined);
    state.browser = undefined;
    state.simulator = undefined;
    state.computer = undefined;
}

export function stopToolEvents(state: ToolState) {
    leave(state);
    state.wakes?.dispose();
}

/** MCP servers belong to the project. Its owner closes them after the last session. */
export function disposeSessionTools(state: ToolState) {
    return Promise.all([killAllShells({ state }), state.lsp?.dispose(), releaseDevices(state)]);
}
