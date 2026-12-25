// What the panel shows for a running shell, with no agent to stop it.
import { expect, test } from "bun:test";
import { isolate } from "./helpers/isolate";
import type { SessionState } from "../src/server/protocol";
import type { BackgroundShell } from "../src/tools/types";

isolate();
const { Background } = await import("../src/server/background");

test("a monitor can be left running for a commit and an unchanged poll sends nothing", async () => {
    const shell: BackgroundShell = {
        id: "one", command: "watch", startedAt: 10, output: "", readOffset: 0, exitCode: null,
        monitor: { description: "events", events: 0, expiresAt: 100 },
        async kill() {
            shell.exitCode = 1;
            return "stopped";
        },
    };
    const state: Pick<SessionState, "shells"> = { shells: [] };
    const running: boolean[] = [];
    const background = new Background({
        id: "session", tools: { shells: new Map([[shell.id, shell]]) },
        agent: () => undefined, closed: () => false, liveSessions: () => true,
        state: () => state,
        setState(patch) {
            Object.assign(state, patch);
            running.push(state.shells[0]!.running);
        },
        workChanged() {}, notify() {}, notice() {}, endAgentsGone() {},
    });
    try {
        background.syncShells();
        background.syncShells(true);
        expect(background.settled(false)).toBe(true);
        expect(background.settled(true)).toBe(false);
        expect(await background.stopBackground(["one", "missing"])).toEqual({ one: "stopped", missing: "unknown" });
        expect(await background.stopBackground(["one"])).toEqual({ one: "ended" });
        expect(background.settled(true)).toBe(true);
        expect(running).toEqual([true, false]);
        await expect(background.killShell("missing")).rejects.toThrow("No background shell missing");
    } finally {
        background.dispose();
    }
});
