// The progress a session shows in the composer or on the phone's goal and schedule sheets.
import type { GoalState, ScheduleInfo } from "@shared/protocol";
import { plural, tokens, turnDuration } from "./format";
import { clockTime, untilText as until } from "../../../src/util/time";
import { schedulePhase } from "../../../src/agent/schedule-info";

/** "Working · 4m 10s · 3 checks · 120k tokens" and the like. */
export function goalStatus(g: GoalState, at: number): string {
    const parts: string[] = [];
    if (g.state === "checking") parts.push("Checking the goal…");
    else if (g.state === "waiting") parts.push(g.retryAt ? `Retrying in ${turnDuration(Math.max(0, g.retryAt - at))}` : "Waiting for background tasks");
    // A CLI's own goal between turns waits for the user's next message (Claude Code has no pause of its own).
    else if (g.state === "paused") parts.push(g.judge === "native" && !g.canPause ? "Waiting for you" : "Paused");
    else parts.push("Working");
    // A paused goal's clock isn't running.
    if (g.state !== "paused") parts.push(turnDuration(Math.max(0, at - g.since)));
    if (g.turns) parts.push(plural(g.turns, "check"));
    if (g.tokens) parts.push(`${tokens(g.tokens)} tokens`);
    return parts.join(" · ");
}

export function nextText(s: ScheduleInfo, at: number): string {
    const phase = schedulePhase(s);
    if (phase === "due") return "Runs when this turn ends";
    if (phase === "paused") return "Paused";
    if (s.nextAt === undefined) return "";
    return s.nextAt - at < 60_000 ? `Next ${clockTime(s.nextAt, at, true)}` : `Next ${clockTime(s.nextAt, at, true)} · in ${until(s.nextAt, at)}`;
}

/**
 * The resume after a usage limit, in a few words: when it picks up again (its prompt is for the agent, not the user).
 * Listed only where no limit card shows it (src/transcript/notices.ts listedSchedules).
 */
export function resumeText(s: ScheduleInfo, at: number): string {
    if (schedulePhase(s) === "due" || s.nextAt === undefined) return "Continues when this turn ends";
    return `Continues after the limit resets · ${clockTime(s.nextAt, at, true)}${s.nextAt - at >= 60_000 ? `, in ${until(s.nextAt, at)}` : ""}`;
}
