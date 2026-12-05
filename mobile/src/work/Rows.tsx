// The rows of a session's background work, as the desktop's side panel draws
// them (gui/src/components/BackgroundTasks.tsx): who runs it (a provider's
// mark, or the kind of command) with a dot for how it stands, what it is, what
// it's doing now (or who ran it), how long, and Stop while it can stop. What
// runs comes first; what finished folds away under it, with Clear finished.

import { memo, useCallback, useEffect, useMemo, useState } from "react";
import { useFocusEffect } from "expo-router";
import { Alert, View } from "react-native";
import { Loading } from "../ui/Loading";
import type { AgentRun, SessionState } from "@shared/protocol";
import { kindName, rowLive, rowMeta, rowProvider, rowTone, runnerName, stopTarget, workSection, type Placed, type WorkRow } from "../../../gui/src/lib/background";
import { agentStep } from "../../../gui/src/lib/agent-marks";
import { shortModelRef } from "../../../gui/src/lib/tool-words";
import { duration } from "../../../gui/src/lib/format";
import type { OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { ProviderIcon } from "../ui/ProviderIcon";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { clock } from "../ui/useNow";
import { font, usePalette, type Palette } from "../ui/theme";
import { Bot, ChevronDown, ChevronRight, Radar, SquareTerminal, Workflow } from "../ui/icons";
import { clearFinished, loadAgentList, stopAll, stopRow } from "./state";
import { openAgent } from "./open";

/** Moves the shared clock each second while `on` (something listed runs) and the screen is in front: only those rows' times draw again. */
export function useTicks(on: boolean) {
    useFocusEffect(
        useCallback(() => {
            if (!on) return;
            clock.set(Date.now());
            const t = setInterval(() => clock.set(Date.now()), 1000);
            return () => clearInterval(t);
        }, [on]),
    );
}

/** One quiet line in a sheet: what's empty, or why it can't show more. */
export function Line({ text, tone = "fg3" }: { text: string; tone?: "fg3" | "warn" | "danger" }) {
    return (
        <T v="small" tone={tone} style={{ paddingHorizontal: 20, paddingTop: 4, paddingBottom: 10 }}>
            {text}
        </T>
    );
}

export function statusColor(p: Palette, status: AgentRun["status"]): string {
    return status === "running" ? p.working : status === "waiting" ? p.warn : status === "done" ? p.ok : status === "failed" ? p.danger : p.fg4;
}

/** Stop, as the composer draws it: a small square in a round button, as big as a thumb. */
export function StopButton({ label, busy, onPress, disabled }: { label: string; busy?: boolean; onPress: () => void; disabled?: boolean }) {
    const p = usePalette();
    return (
        <Tap
            accessibilityRole="button"
            accessibilityLabel={label}
            haptic
            disabled={busy || disabled}
            onPress={onPress}
            style={{ width: 44, height: 44, alignItems: "center", justifyContent: "center", opacity: disabled ? 0.4 : 1 }}
        >
            <View style={{ width: 32, height: 32, borderRadius: 16, backgroundColor: p.sheet2, alignItems: "center", justifyContent: "center" }}>
                {busy ? <Loading size="small" color={p.fg2} /> : <View style={{ width: 10, height: 10, borderRadius: 2.5, backgroundColor: p.fg }} />}
            </View>
        </Tap>
    );
}

function KindIcon({ kind, color }: { kind: WorkRow["kind"]; color: string }) {
    const I = kind === "shell" ? SquareTerminal : kind === "monitor" ? Radar : kind === "agent" ? Bot : Workflow;
    return <I size={20} color={color} strokeWidth={2} />;
}

interface ItemProps {
    s: OpenSession;
    row: WorkRow;
    depth: number;
    /** Who runs it: a provider's id (its mark), or none (Cavvy's own commands). */
    provider?: string;
    runner: string;
    shells: SessionState["shells"];
    online: boolean;
}

const sameRow = (a: WorkRow, b: WorkRow) =>
    a.key === b.key &&
    a.status === b.status &&
    a.label === b.label &&
    a.kind === b.kind &&
    a.startedAt === b.startedAt &&
    a.endedAt === b.endedAt &&
    a.agent === b.agent &&
    a.tasks.length === b.tasks.length &&
    a.tasks.every((t, i) => t === b.tasks[i]);

const Item = memo(
    function Item({ s, row: r, depth, provider, runner, shells, online }: ItemProps) {
        const p = usePalette();
        const [stopping, setStopping] = useState(false);
        const live = rowLive(r);
        const target = stopTarget(r);
        const command = r.kind === "shell" || r.kind === "monitor";
        // Who runs it is said on the second line, except while that says what it's doing.
        const who = r.kind === "agent" ? [runner, shortModelRef(r.agent?.model)].filter(Boolean).join(" · ") : `${kindName(r)} · ${runner}`;
        const doing = live && r.agent ? agentStep(r.agent)?.text : undefined;
        // Its time moves only while it runs: the rows that don't, don't draw again.
        const meta = useStore(clock, (now) => rowMeta(r, shells, now, duration, runner));
        const tone = rowTone(r);
        const mark = !command && r.kind !== "workflow" && provider;
        const a = r.agent;
        const body = (
            <>
                <View style={{ width: 24, alignItems: "center" }}>
                    {mark ? <ProviderIcon id={mark} name={runner} size={20} /> : <KindIcon kind={r.kind} color={p.fg2} />}
                    <View
                        style={{ position: "absolute", right: -4, bottom: -3, width: 10, height: 10, borderRadius: 5, backgroundColor: statusColor(p, r.status), borderWidth: 2, borderColor: p.sheet }}
                    />
                </View>
                <View style={{ flex: 1, gap: 2 }}>
                    <T v="row" numberOfLines={1} style={r.kind === "shell" ? { fontFamily: font.mono, fontSize: 15 } : undefined}>
                        {r.label}
                    </T>
                    <T v="meta" tone="fg3" numberOfLines={1}>
                        {doing ?? who}
                    </T>
                </View>
                <T v="meta" tone={tone === "warn" ? "warn" : tone === "err" ? "danger" : tone === "ok" ? "ok" : "fg3"} numberOfLines={1} style={{ maxWidth: 140, fontVariant: ["tabular-nums"] }}>
                    {meta}
                </T>
                {target ? (
                    <StopButton
                        label={`Stop ${kindName(r).toLowerCase()}: ${r.label}`}
                        busy={stopping}
                        disabled={!online}
                        onPress={() => {
                            setStopping(true);
                            void stopRow(s, r).finally(() => setStopping(false));
                        }}
                    />
                ) : a ? (
                    <ChevronRight size={18} color={p.fg3} />
                ) : null}
            </>
        );
        const style = {
            flexDirection: "row" as const,
            alignItems: "center" as const,
            gap: 14,
            minHeight: 60,
            paddingVertical: 8,
            paddingLeft: 20 + Math.min(depth, 4) * 18,
            paddingRight: target ? 8 : 20,
            opacity: live ? 1 : 0.85,
        };
        return a ? (
            <Tap accessibilityRole="button" accessibilityLabel={`Open ${r.label}`} feedback="fill" onPress={() => openAgent(s.key, a.id, true)} style={style}>
                {body}
            </Tap>
        ) : (
            <View style={style}>{body}</View>
        );
    },
    (a, b) => sameRow(a.row, b.row) && a.depth === b.depth && a.provider === b.provider && a.runner === b.runner && a.shells === b.shells && a.s === b.s && a.online === b.online,
);

function Rows({
    s,
    placed,
    state,
    agents,
    providers,
    online,
}: {
    s: OpenSession;
    placed: Placed[];
    state: SessionState;
    agents: AgentRun[];
    providers: readonly { id: string; name: string }[];
    online: boolean;
}) {
    return (
        <>
            {placed.map(({ row, depth }) => {
                const provider = rowProvider(row, state.model?.provider, agents);
                return <Item key={row.key} s={s} row={row} depth={depth} provider={provider} runner={provider ? runnerName({ provider }, providers) : "Cavvy"} shells={state.shells} online={online} />;
            })}
        </>
    );
}

/** A small heading over a group of rows, with what can be done to all of them at its right. */
export function Heading({ label, count, right }: { label: string; count?: number; right?: React.ReactNode }) {
    return (
        <View style={{ flexDirection: "row", alignItems: "center", minHeight: 40, paddingLeft: 20, paddingRight: 8, paddingTop: 8 }}>
            <T v="sub" tone="fg3" style={{ flex: 1 }}>
                {label}
                {count !== undefined ? `  ${count}` : ""}
            </T>
            {right}
        </View>
    );
}

/**
 * A list's background work: Running, with Stop all (asked first) when more than one can stop; then the finished ones,
 * folded while something runs, with Clear finished.
 */
export function WorkList({
    s,
    tab,
    rows,
    state,
    agents,
    providers,
    online,
}: {
    s: OpenSession;
    tab: "agents" | "commands";
    rows: WorkRow[];
    state: SessionState;
    agents: AgentRun[];
    providers: readonly { id: string; name: string }[];
    online: boolean;
}) {
    const p = usePalette();
    const sec = useMemo(() => workSection(rows), [rows]);
    /** The user's choice to show the finished ones; until then, shown when nothing runs. */
    const [showDone, setShowDone] = useState<boolean>();
    const expanded = showDone ?? sec.running.length === 0;
    // Finished sub-agents the session was only told the number of: asked for as the list shows them.
    const more = useStore(s.store, (x) => (tab === "agents" ? x.view?.agentsMore : undefined));
    useEffect(() => {
        if (more && expanded && online) void loadAgentList(s);
    }, [more !== undefined, expanded, online]);
    const what = tab === "agents" ? "agent" : "command";
    const askStopAll = () =>
        Alert.alert(`Stop all background ${what}s?`, "They won't report back.", [
            { text: "Cancel", style: "cancel" },
            {
                text: "Stop all",
                style: "destructive",
                onPress: () =>
                    void stopAll(
                        s,
                        sec.running.map((x) => x.row),
                        tab === "commands",
                    ),
            },
        ]);
    const finished = sec.finished.length + (more?.count ?? 0);
    const failedCount = sec.failed + (more?.failed ?? 0);
    return (
        <View>
            {sec.running.length ? (
                <>
                    <Heading
                        label="Running"
                        count={sec.live}
                        right={
                            sec.stoppable > 1 && online ? (
                                <Tap accessibilityRole="button" onPress={askStopAll} style={{ minHeight: 40, paddingHorizontal: 12, justifyContent: "center" }}>
                                    <T v="sub" weight="600" tone="danger">
                                        Stop all
                                    </T>
                                </Tap>
                            ) : undefined
                        }
                    />
                    <Rows s={s} placed={sec.running} state={state} agents={agents} providers={providers} online={online} />
                </>
            ) : null}
            {finished ? (
                <>
                    <Tap
                        accessibilityRole="button"
                        accessibilityState={{ expanded }}
                        onPress={() => setShowDone(!expanded)}
                        style={{ flexDirection: "row", alignItems: "center", gap: 6, minHeight: 44, paddingHorizontal: 20, paddingTop: sec.running.length ? 10 : 4 }}
                    >
                        <T v="sub" tone="fg3">
                            Finished{`  ${finished}`}
                        </T>
                        {failedCount ? (
                            <T v="sub" tone="danger">
                                {` · ${failedCount} failed`}
                            </T>
                        ) : null}
                        <View style={{ flex: 1 }} />
                        {expanded ? <ChevronDown size={17} color={p.fg3} /> : <ChevronRight size={17} color={p.fg3} />}
                    </Tap>
                    {expanded ? (
                        <>
                            <Rows s={s} placed={sec.finished} state={state} agents={agents} providers={providers} online={online} />
                            {more && !sec.finished.length ? <Loading color={p.fg3} style={{ padding: 16 }} /> : null}
                            <Tap
                                accessibilityRole="button"
                                onPress={() => void clearFinished(s, tab)}
                                style={{ alignSelf: "center", minHeight: 44, paddingHorizontal: 18, justifyContent: "center", marginTop: 4 }}
                            >
                                <T v="sub" weight="500" tone="fg2">
                                    Clear finished
                                </T>
                            </Tap>
                        </>
                    ) : null}
                </>
            ) : null}
        </View>
    );
}
