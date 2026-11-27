// A plan the agent presented (its ExitPlanMode call), in its turn, as the
// desktop's plan card (gui/src/components/blocks/PlanCard.tsx): "Plan" and
// where it stands (approved, waiting on you, set aside), its title and the
// start of it. It opens the plan, with what can be done with it. A plan taken
// to a new worktree says where under it, and opens that session.

import { memo, useMemo } from "react";
import { View } from "react-native";
import { router } from "expo-router";
import type { PlanLink, SessionState, ToolBlock } from "@shared/protocol";
import { linkOwner, planBody, planCalls, planState, planTitle } from "../../../gui/src/lib/plan-chat";
import { keyOf, openSession, splitKey } from "../state/app";
import type { Machine } from "../state/machine";
import { goToSession } from "../sessions/SessionRow";
import { Marked } from "../find/marks";
import { Button } from "../ui/Button";
import { Card } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { ChevronRight, ClipboardList, FolderGit2, GitBranchPlus, Save } from "../ui/icons";

/** The plan, to read, with Save and New worktree. Without `toolId`, the session's latest. */
export function openPlan(sessionKey: string, toolId?: string) {
    router.push({ pathname: "/plan", params: { key: sessionKey, ...(toolId ? { tool: toolId } : {}) } });
}

/** Save the plan, or carry it out in a new worktree (`replace`: in place of the sheet open now). */
export function openPlanForm(sessionKey: string, toolId: string | undefined, kind: "save" | "worktree", replace = false) {
    if (replace) router.back();
    router.push({ pathname: "/plan-form", params: { key: sessionKey, kind, ...(toolId ? { tool: toolId } : {}) } });
}

/** The worktrees this plan was taken to: the links that name it (an older link: the newest plan presented before it). */
function linksOf(state: SessionState, toolId: string, sessionKey: string): PlanLink[] {
    const to = (state.planLinks ?? []).filter((l) => l.role === "to");
    if (!to.length) return [];
    if (to.every((l) => l.plan !== undefined)) return to.filter((l) => l.plan === toolId);
    const plans = planCalls(openSession(sessionKey)?.store.get().view?.turns ?? []);
    return to.filter((l) => linkOwner(plans, l) === toolId);
}

/** The plan under its title, a few lines of it, as plain words. */
function glimpse(plan: string): string {
    return planBody(plan)
        .split("\n")
        .map((l) =>
            l
                .replace(/^\s*(#{1,6}\s+|[-*+]\s+|\d{1,3}[.)]\s+|>\s*)/, "")
                .replace(/[*_`]/g, "")
                .trim(),
        )
        .filter(Boolean)
        .slice(0, 4)
        .join("\n");
}

export const PlanCard = memo(function PlanCard({ t, state, sessionKey }: { t: ToolBlock; state: SessionState; sessionKey: string }) {
    const p = usePalette();
    const text = String(t.input?.plan ?? "");
    const title = planTitle(text) || "Plan";
    const lines = useMemo(() => glimpse(text), [text]);
    const waiting = state.interactions.some((i) => i.kind === "plan" && (i.toolId ?? i.id) === t.id);
    const st = planState(t, waiting);
    const links = linksOf(state, t.id, sessionKey);
    const { machineId } = splitKey(sessionKey);
    return (
        <Card style={{ overflow: "hidden" }}>
            <Tap
                feedback="fill"
                accessibilityRole="button"
                accessibilityLabel={`Plan: ${title}${st ? `, ${st.label}` : ""}`}
                accessibilityHint="Opens the plan"
                onPress={() => openPlan(sessionKey, t.id)}
                style={{ paddingHorizontal: 16, paddingVertical: 14, gap: 6 }}
            >
                <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                    <ClipboardList size={15} color={p.plan} strokeWidth={2} />
                    <T v="meta" tone="plan" weight="600" style={{ flex: 1 }}>
                        Plan
                    </T>
                    {st ? (
                        <T v="meta" tone={st.tone === "ok" ? "ok" : st.tone === "wait" ? "warn" : "fg3"} numberOfLines={1} style={{ flexShrink: 1 }}>
                            {st.label}
                        </T>
                    ) : null}
                    <ChevronRight size={16} color={p.fg3} />
                </View>
                <T v="heading" numberOfLines={2}>
                    <Marked text={title} />
                </T>
                {lines ? (
                    <T v="sub" tone="fg3" numberOfLines={3}>
                        {lines}
                    </T>
                ) : null}
            </Tap>
            {links.map((l) => (
                <Tap
                    key={`${l.session}:${l.at}`}
                    feedback="fill"
                    accessibilityRole="button"
                    accessibilityLabel={`Implementing on ${l.branch}`}
                    accessibilityHint="Opens that session"
                    onPress={() => goToSession(keyOf(machineId, l.session))}
                    style={{ flexDirection: "row", alignItems: "center", gap: 9, paddingHorizontal: 16, minHeight: 46, borderTopWidth: hairline, borderTopColor: p.line }}
                >
                    <GitBranchPlus size={16} color={p.fg2} strokeWidth={1.9} />
                    <T v="sub" numberOfLines={1} style={{ flex: 1 }}>
                        Implementing on{" "}
                        <T v="sub" mono>
                            {l.branch}
                        </T>
                    </T>
                    <ChevronRight size={16} color={p.fg3} />
                </Tap>
            ))}
        </Card>
    );
});

/** Under a plan waiting on you: what else it can become than approved here (the desktop's quiet row). */
export function PlanAskActions({ machine, sessionId, toolId }: { machine: Machine; sessionId: string; toolId: string }) {
    const p = usePalette();
    const key = keyOf(machine.id, sessionId);
    return (
        <View style={{ flexDirection: "row", gap: 8, marginTop: -4 }}>
            <Button
                kind="quiet"
                label="New worktree"
                icon={<FolderGit2 size={17} color={p.fg2} strokeWidth={1.9} />}
                onPress={() => openPlanForm(key, toolId, "worktree")}
                style={{ flex: 1.3, paddingHorizontal: 10 }}
            />
            <Button kind="quiet" label="Save" icon={<Save size={17} color={p.fg2} strokeWidth={1.9} />} onPress={() => openPlanForm(key, toolId, "save")} style={{ flex: 1, paddingHorizontal: 10 }} />
        </View>
    );
}
