// The goal the session's agent CLI keeps itself (Claude Code's or Codex's /goal), as it last reported it, and what
// becomes of it as the session switches model. Both apps show it in their own way.
import { getProvider } from "../providers/registry";
import type { ModelInfo } from "../providers/types";
import { redact } from "../util/redact";
import type { Agent } from "./agent";
import { nativeGoalBack, nativeGoalEnd, nativeGoalLeft, nativeGoals, type NativeGoal } from "./goal";

interface SessionNativeGoalHost {
    agent(): Pick<Agent, "pauseNativeGoal" | "backgroundTasks"> | undefined;
    /** Said in the conversation, and kept in it. */
    say(message: string, level: "info" | "warn"): void;
    /** As `say`, for a goal's end. */
    ended(message: string, level: "info" | "warn"): void;
    changed(): void;
}

export class SessionNativeGoal {
    constructor(private readonly host: SessionNativeGoalHost) {}

    current?: NativeGoal;

    /** One paused as the session switched away from its CLI (#412): shown again, with how to go on, back on it. */
    private left?: NativeGoal;

    /** The CLI's goal changed: shown, and its end said (Codex says when it's met; Claude Code says so itself). */
    reported(g: NativeGoal | null) {
        const end = g && nativeGoalEnd(g);
        if (end) {
            // Said once, as it ends: Codex still reports a met goal at the start of later runs.
            if (this.current?.condition === g!.condition) this.host.ended(end, g!.status === "failed" ? "warn" : "info");
            g = null;
        }
        this.current = g ?? undefined;
        this.host.changed();
    }

    /**
     * The model switched from provider `from` to `to`. A CLI's own goal stays with that CLI: another provider doesn't
     * carry it on, and one going on pauses there, so the CLI starts no turns of its own for it while the session is on
     * another model (its background work goes on). Back on that CLI, a goal left paused shows again, and how to go on is said.
     */
    async switched(from: string | undefined, to: ModelInfo) {
        const had = this.current;
        if (had && had.provider !== to.provider) this.reported(null);
        const left = this.left;
        if (left && left.provider === to.provider) {
            this.left = undefined;
            this.reported(left);
            this.host.say(nativeGoalBack(left), "info");
        }
        const agent = this.host.agent();
        if (!from || from === to.provider || !nativeGoals(from) || !agent) return;
        const name = getProvider(from)?.name ?? from;
        let paused: NativeGoal | undefined;
        try {
            paused = await agent.pauseNativeGoal(from);
        } catch (e) {
            this.host.say(`Couldn't pause ${name}'s goal (${redact((e as Error).message)}). ${name} may go on with it by itself; its turns aren't taken up while this session is on another model.`, "warn");
        }
        if (paused) this.host.say(nativeGoalLeft(paused, agent.backgroundTasks().filter((t) => t.provider === from && t.status === "running").length), "info");
        const kept = paused ?? (had?.provider === from && had.status === "paused" ? had : undefined);
        if (kept) this.left = kept;
    }
}
