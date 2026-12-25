// Watch a live turn's goal until its result or the end of the process.

import type { AgentEvent } from "../agent/agent";
import { accountEnv } from "../providers/accounts";
import { ClaudeGoalWatch, claudeTranscriptFile, claudeGoal } from "./claude-goal";
import { liveTiming } from "./claude-protocol";
import type { BackendTurn, SessionHost } from "./types";

interface GoalHost {
    readonly def: { id: string };
    readonly cfg: Pick<BackendTurn, "accountId" | "cwd">;
    readonly sessionId?: string;
    readonly onScreen: SessionHost["onScreen"];
    emit(e: AgentEvent): void;
}

export class ClaudeLiveGoals {
    constructor(private readonly host: GoalHost) {}

    private goals?: ClaudeGoalWatch;
    private goalTimer?: ReturnType<typeof setTimeout>;

    startGoalWatch() {
        clearTimeout(this.goalTimer);
        const env = (() => {
            try {
                return accountEnv(this.host.def.id, this.host.cfg.accountId, this.host.cfg.cwd);
            } catch {
                return {} as Record<string, string>;
            }
        })();
        const cwd = this.host.cfg.cwd;
        this.goals = new ClaudeGoalWatch(() => (this.host.sessionId ? claudeTranscriptFile(env.CLAUDE_CONFIG_DIR ?? process.env.CLAUDE_CONFIG_DIR, cwd, this.host.sessionId) : undefined), Date.now(), (goal) => this.host.emit({ type: "goal", goal }));
        // Off screen, less often (each look reads what the CLI wrote since): its end is looked at as the turn ends.
        const next = () => {
            this.goalTimer = setTimeout(() => {
                this.goals?.poll();
                next();
            }, this.host.onScreen?.() === false ? liveTiming.goalHiddenPollMs : liveTiming.goalPollMs);
        };
        next();
    }

    active(value: unknown) {
        this.goals?.poll();
        if (this.goals?.found) return;
        const goal = claudeGoal(value);
        if (goal || value === null) this.host.emit({ type: "goal", goal });
    }

    finish() {
        clearTimeout(this.goalTimer);
        this.goals?.poll();
    }

    close() {
        clearTimeout(this.goalTimer);
    }
}
