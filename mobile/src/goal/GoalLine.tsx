// The session's /goal, as the desktop shows it over the message box
// (gui/src/components/GoalTab.tsx): a line with what it's working toward and
// where it stands, above the box here too. It opens the goal's sheet, with
// pause, resume and clear.

import { memo } from "react";
import { router } from "expo-router";
import type { GoalState } from "@shared/protocol";
import { plural, tokens, turnDuration } from "../../../gui/src/lib/format";
import { Spinner } from "../transcript/Spinner";
import { lift } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { ChevronRight, Goal } from "../ui/icons";

/** Where it stands, in a word or two (the first part of goalStatus). */
export function goalWord(g: GoalState): string {
    if (g.state === "checking") return "Checking";
    if (g.state === "waiting") return "Waiting";
    // A CLI's own goal between turns waits for the user's next message (Claude Code has no pause of its own).
    if (g.state === "paused") return g.judge === "native" && !g.canPause ? "Waiting for you" : "Paused";
    return "Working";
}

/** "Working · 4m 10s · 3 checks · 120k tokens" and the like (the desktop's goalStatus). */
export function goalStatus(g: GoalState, at: number): string {
    const parts: string[] = [];
    if (g.state === "checking") parts.push("Checking the goal…");
    else if (g.state === "waiting") parts.push(g.retryAt ? `Retrying in ${turnDuration(Math.max(0, g.retryAt - at))}` : "Waiting for background tasks");
    else parts.push(goalWord(g));
    // A paused goal's clock isn't running.
    if (g.state !== "paused") parts.push(turnDuration(Math.max(0, at - g.since)));
    if (g.turns) parts.push(plural(g.turns, "check"));
    if (g.tokens) parts.push(`${tokens(g.tokens)} tokens`);
    return parts.join(" · ");
}

/** Claude Code's goals don't pause (Stop interrupts the turn, and it carries on with the next message). */
export const goalPausable = (g: GoalState) => g.judge !== "native" || !!g.canPause;

export const GoalLine = memo(function GoalLine({ sessionKey, goal }: { sessionKey: string; goal: GoalState }) {
    const p = usePalette();
    const word = goalWord(goal);
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={`Goal: ${goal.condition}. ${word}`}
            onPress={() => router.push({ pathname: "/goal", params: { key: sessionKey } })}
            style={[
                {
                    minHeight: 42,
                    borderRadius: 21,
                    backgroundColor: p.ctl,
                    borderWidth: hairline,
                    borderColor: p.ctlStroke,
                    flexDirection: "row",
                    alignItems: "center",
                    gap: 9,
                    paddingLeft: 14,
                    paddingRight: 10,
                },
                lift(p, 2),
            ]}
        >
            {goal.state === "checking" ? (
                <Spinner size={15} color={p.working} />
            ) : (
                <Goal size={16} color={goal.state === "waiting" ? p.warn : goal.state === "paused" ? p.fg3 : p.fg2} strokeWidth={2} />
            )}
            <T v="small" numberOfLines={1} style={{ flex: 1 }}>
                {goal.condition}
            </T>
            <T v="meta" tone={goal.state === "waiting" ? "warn" : "fg3"}>
                {word}
            </T>
            <ChevronRight size={16} color={p.fg3} />
        </Tap>
    );
});
