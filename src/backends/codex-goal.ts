// Codex's own thread goal, as Cavvy shows it, and the /goal command that sets it.

import { parseGoalCommand, type NativeGoal, type GoalCommand } from "../agent/goal";

/** `/goal …` as the prompt, for Codex's own goals; undefined for anything else. */
export function codexGoalCommand(prompt: string): GoalCommand | undefined {
    const m = prompt.trim().match(/^\/goal(?:\s+([\s\S]*))?$/i);
    return m ? parseGoalCommand(m[1] ?? "") : undefined;
}

const CODEX_GOAL_STATUS: Record<string, NativeGoal["status"]> = { active: "active", paused: "paused", blocked: "blocked", usageLimited: "limited", budgetLimited: "limited", complete: "complete" };

/** A ThreadGoal from Codex's app-server (thread/goal/get, set, updated). */
export function codexGoal(raw: unknown): NativeGoal | null {
    if (!raw || typeof raw !== "object") return null;
    const g = raw as { objective?: unknown; status?: unknown; createdAt?: unknown; tokensUsed?: unknown };
    const condition = typeof g.objective === "string" ? g.objective.trim() : "";
    if (!condition) return null;
    return {
        provider: "codex",
        condition,
        status: CODEX_GOAL_STATUS[String(g.status)] ?? "paused",
        since: typeof g.createdAt === "number" ? g.createdAt * 1000 : Date.now(),
        ...(typeof g.tokensUsed === "number" ? { tokens: Math.max(0, g.tokensUsed) } : {}),
    };
}

export function describeCodexGoal(g: NativeGoal): string {
    const status = g.status === "limited" ? "stopped at a limit" : g.status === "complete" ? "achieved" : g.status;
    return `◎ Goal (Codex, ${status}): ${g.condition}`;
}
