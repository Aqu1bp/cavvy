// Rewind, as the desktop's dialog (gui/src/components/RewindDialog.tsx): your prompts, the latest first; choosing one
// shows what going back to before it undoes, and the buttons to do it (both, the conversation only, the code only).
// Rewound, the prompt comes back into the message box. Opened on one prompt (a long press on it), it starts there.

import { memo, useCallback, useEffect, useState } from "react";
import { Alert, ScrollView, View } from "react-native";
import { router, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { RewindPlanInfo, RewindTargetInfo } from "@shared/protocol";
import { plural } from "../../../gui/src/lib/format";
import { promptPreview } from "../../../gui/src/lib/review-comments";
import { openSession, say, type OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { usePhase } from "../sessions/MachinesPill";
import { errText, LONG_MS } from "../control/actions";
import { busyNotIdle } from "../../../gui/src/lib/session-status";
import { Late, Note } from "../control/bits";
import { Button } from "../ui/Button";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, radius, usePalette } from "../ui/theme";
import { AlertTriangle, ChevronRight, FileMinus2, FilePen, FilePlus2 } from "../ui/icons";
import { changedLabel, filesHeading, noFilesLine, planWarnings, rewoundToast, shellNote } from "../control/rewind-words";

export default function RewindSheet() {
    const { key: raw, index } = useLocalSearchParams<{ key: string; index?: string }>();
    const s = openSession(decodeURIComponent(raw ?? ""));
    useEffect(() => markShown("rewind sheet", true), []);
    if (!s)
        return (
            <View>
                <SheetHeader title="Rewind" />
                <Note text="This session's machine isn't connected." />
            </View>
        );
    const first = index === undefined || index === "" ? undefined : Number(index);
    return <Rewind s={s} first={Number.isInteger(first) ? first : undefined} />;
}

type Going = "both" | "conversation" | "code";

function Rewind({ s, first }: { s: OpenSession; first?: number }) {
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const connected = usePhase(s.machine) === "open";
    const busy = useStore(s.store, (x) => busyNotIdle(x.view?.state));
    const [targets, setTargets] = useState<RewindTargetInfo[]>();
    const [error, setError] = useState<string>();
    const [tries, setTries] = useState(0);
    const [chosen, setChosen] = useState<number | undefined>(first);
    const [plan, setPlan] = useState<RewindPlanInfo>();
    const [planError, setPlanError] = useState<string>();
    const [planTries, setPlanTries] = useState(0);
    const [going, setGoing] = useState<Going>();
    const [failed, setFailed] = useState<string>();
    const [footer, setFooter] = useState(0);

    // Open, the session doesn't compact while idle under it: that would change what can be rewound to.
    useEffect(() => {
        if (!connected) return;
        void s.machine.call("session.draft", { id: s.id, present: true, dialog: true }).catch(() => undefined);
        return () => void s.machine.call("session.draft", { id: s.id, present: false, dialog: true }).catch(() => undefined);
    }, [s, connected]);

    useEffect(() => {
        if (!connected || busy) return;
        let live = true;
        setError(undefined);
        s.machine.call("session.rewindTargets", { id: s.id }, LONG_MS).then(
            (t) => live && (setTargets(t), markShown("rewind prompts")),
            (e) => live && setError(errText(e, "Couldn't list your prompts")),
        );
        return () => {
            live = false;
        };
    }, [s, connected, busy, tries]);

    // A plan is for the conversation as it is now: asked for again whenever that may have moved.
    useEffect(() => {
        setPlan(undefined);
        setPlanError(undefined);
        setFailed(undefined);
        if (chosen === undefined || !connected || busy) return;
        let live = true;
        s.machine.call("session.rewindPlan", { id: s.id, index: chosen }, LONG_MS).then(
            (v) => live && setPlan(v),
            (e) => live && setPlanError(errText(e, "Couldn't check what it undoes")),
        );
        return () => {
            live = false;
        };
    }, [s, chosen, connected, busy, planTries]);

    const choose = useCallback((index: number) => setChosen(index), []);

    // The session's last restore can still be undone: after a restart too, once the toast's Undo is gone.
    const [canUndo, setCanUndo] = useState(false);
    useEffect(() => {
        setCanUndo(false);
        if (!connected || busy) return;
        let live = true;
        s.machine.call("session.rewindCanUndo", { id: s.id }).then(
            (v) => live && setCanUndo(v === true),
            () => undefined,
        );
        return () => {
            live = false;
        };
    }, [s, connected, busy]);

    const go = async (code: boolean, conversation: boolean, which: Going, sure = false) => {
        if (!plan || going) return;
        // Files changed since by something else: restoring them loses that, so it's asked.
        if (code && !sure && plan.restore.some((r) => r.outside)) {
            Alert.alert("Restore files changed outside?", "The edits made to them since are lost.", [
                { text: "Cancel", style: "cancel" },
                { text: "Restore anyway", style: "destructive", onPress: () => void go(code, conversation, which, true) },
            ]);
            return;
        }
        setGoing(which);
        setFailed(undefined);
        try {
            const r = await s.machine.call("session.rewind", { id: s.id, index: plan.index, planId: plan.planId, code, conversation }, LONG_MS);
            // The prompt, and what it carried, back into the box.
            if (conversation && !r.failed.length) s.draftBack.set({ text: r.text, images: r.images, files: r.files, after: false, at: Date.now() });
            router.back();
            const said = rewoundToast({ code, conversation, restored: r.restored.length, failed: r.failed.length, undo: !!r.undo });
            const undo = r.undo && said.undo ? { label: said.undo, run: () => undoRestore(s, r.undo) } : undefined;
            const f = r.failed[0];
            // One toast at a time here: a failure says so, and still offers to put back what was restored.
            if (f) say(r.failed.length === 1 ? `Couldn't restore ${f.path}: ${f.error}` : `Couldn't restore ${plural(r.failed.length, "file")}`, "error", undo);
            else say(said.text, "info", undo);
        } catch (e) {
            setFailed(errText(e, "Couldn't rewind"));
            setGoing(undefined);
        }
    };

    const target = chosen === undefined ? undefined : targets?.find((t) => t.index === chosen);
    const blocked = !connected ? `${s.machine.name} isn't connected.` : busy ? "Wait for the response to finish, or stop it." : undefined;

    let body: React.ReactNode;
    if (chosen === undefined) {
        if (blocked) body = <Note text={blocked} />;
        else if (!targets && error) body = <Note text={error} action={{ label: "Try again", run: () => setTries((n) => n + 1) }} />;
        else if (!targets) body = <Late />;
        else if (!targets.length) body = <Note text="Nothing to rewind to yet." />;
        else
            body = (
                <>
                    <T v="small" tone="fg3" style={{ paddingHorizontal: 20, paddingBottom: 6 }}>
                        Go back to before one of your prompts
                    </T>
                    {targets.map((t) => (
                        <TargetRow key={t.index} t={t} onPress={choose} />
                    ))}
                    {canUndo ? (
                        <View style={{ paddingHorizontal: 20, paddingTop: 14, alignItems: "flex-start" }}>
                            <Button
                                label="Undo last restore"
                                onPress={() => {
                                    setCanUndo(false);
                                    router.back();
                                    void undoRestore(s);
                                }}
                            />
                        </View>
                    ) : null}
                </>
            );
    } else {
        body = (
            <View style={{ paddingHorizontal: 20, gap: 14 }}>
                <T v="small" tone="fg3">
                    Back to before this prompt
                </T>
                {target ? (
                    <View style={{ alignSelf: "flex-end", maxWidth: "85%", backgroundColor: p.bubble, borderRadius: 21, borderBottomRightRadius: 7, paddingHorizontal: 15, paddingVertical: 10 }}>
                        <T v="body" numberOfLines={4}>
                            {promptPreview(target.text) || "(empty prompt)"}
                        </T>
                    </View>
                ) : null}
                {blocked ? (
                    <T v="small" tone="fg3">
                        {blocked}
                    </T>
                ) : planError ? (
                    <View style={{ gap: 14, alignItems: "flex-start" }}>
                        <T v="small" tone="fg3">
                            {planError}
                        </T>
                        <Button label="Try again" onPress={() => setPlanTries((n) => n + 1)} />
                    </View>
                ) : plan ? (
                    <PlanView plan={plan} />
                ) : (
                    <Late />
                )}
            </View>
        );
    }

    const files = !!plan?.restore.length;
    const ready = chosen !== undefined && !!plan && !blocked && !planError;
    return (
        <>
            <ScrollView style={{ backgroundColor: p.sheet }} stickyHeaderIndices={[0]} contentContainerStyle={{ paddingBottom: ready ? footer + 16 : insets.bottom + 20 }}>
                <View collapsable={false} style={{ backgroundColor: p.sheet }}>
                    <SheetHeader title="Rewind" onBack={chosen === undefined ? undefined : () => setChosen(undefined)} />
                </View>
                {body}
            </ScrollView>
            {ready ? (
                <View
                    onLayout={(e) => setFooter(e.nativeEvent.layout.height)}
                    style={{
                        position: "absolute",
                        left: 0,
                        right: 0,
                        bottom: 0,
                        borderTopWidth: hairline,
                        borderTopColor: p.line,
                        paddingHorizontal: 16,
                        paddingTop: 12,
                        paddingBottom: insets.bottom + 10,
                        gap: 8,
                        backgroundColor: p.sheet,
                    }}
                >
                    {failed ? (
                        <T v="small" tone="danger" style={{ paddingBottom: 4 }}>
                            {failed}
                        </T>
                    ) : null}
                    {files ? (
                        <>
                            <Button kind="ink" label="Restore both" busy={going === "both"} disabled={!!going} onPress={() => void go(true, true, "both")} />
                            <Button label="Conversation only" busy={going === "conversation"} disabled={!!going} onPress={() => void go(false, true, "conversation")} />
                            <Button label="Code only" busy={going === "code"} disabled={!!going} onPress={() => void go(true, false, "code")} />
                        </>
                    ) : (
                        <Button kind="ink" label="Rewind conversation" busy={going === "conversation"} disabled={!!going} onPress={() => void go(false, true, "conversation")} />
                    )}
                </View>
            ) : null}
        </>
    );
}

const TargetRow = memo(function TargetRow({ t, onPress }: { t: RewindTargetInfo; onPress: (index: number) => void }) {
    const p = usePalette();
    const text = promptPreview(t.text) || "(empty prompt)";
    const detail = changedLabel(t);
    return (
        <Tap
            feedback="fill"
            accessibilityRole="button"
            accessibilityLabel={detail ? `${text}, ${detail}` : text}
            onPress={() => onPress(t.index)}
            style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, minHeight: 56, paddingVertical: 10 }}
        >
            <View style={{ flex: 1, gap: 2 }}>
                <T v="row" numberOfLines={2}>
                    {text}
                </T>
                {detail ? (
                    <T v="meta" tone="fg3" numberOfLines={1}>
                        {detail}
                    </T>
                ) : null}
            </View>
            <ChevronRight size={18} color={p.fg4} strokeWidth={2} />
        </Tap>
    );
});

/** What going back undoes: the files Cavvy changed since (restored, or deleted if it made them), and what it can't undo. */
function PlanView({ plan }: { plan: RewindPlanInfo }) {
    const p = usePalette();
    const warn = (text: string, key?: string) => (
        <View key={key} style={{ flexDirection: "row", gap: 8, alignItems: "flex-start", backgroundColor: p.warnBg, borderRadius: radius.row, paddingHorizontal: 12, paddingVertical: 9 }}>
            <AlertTriangle size={15} color={p.warn} style={{ marginTop: 2 }} />
            <T v="small" tone="warn" style={{ flex: 1 }}>
                {text}
            </T>
        </View>
    );
    // A refusal has said it already.
    const none = plan.refused ? undefined : noFilesLine(plan);
    const shell = shellNote(plan);
    return (
        <View style={{ gap: 12 }}>
            {planWarnings(plan).map((w) => warn(w, w))}
            {plan.restore.length ? (
                <View style={{ gap: 8 }}>
                    <T v="small" tone="fg2">
                        {filesHeading(plan)}
                    </T>
                    {plan.restore.map((r) => (
                        <View key={r.path} style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 24 }}>
                            {r.action === "delete" ? <FileMinus2 size={15} color={p.danger} /> : r.action === "create" ? <FilePlus2 size={15} color={p.fg3} /> : <FilePen size={15} color={p.fg3} />}
                            <T v="code" mono numberOfLines={1} ellipsizeMode="head" style={{ flex: 1 }}>
                                {r.path}
                            </T>
                            {r.outside ? (
                                <T v="tiny" tone="warn" weight="600">
                                    changed outside
                                </T>
                            ) : null}
                            <T v="meta" tone="fg3">
                                {r.action === "delete" ? "delete" : r.action === "create" ? "recreate" : "restore"}
                            </T>
                        </View>
                    ))}
                    {plan.more ? (
                        <T v="meta" tone="fg3">
                            and {plan.more} more
                        </T>
                    ) : null}
                </View>
            ) : none ? (
                <T v="small" tone="fg3">
                    {none}
                </T>
            ) : null}
            {plan.skipped.map((k) => warn(`${k.path}: ${k.reason}`, k.path))}
            {shell ? (
                <T v="meta" tone="fg3">
                    {shell}
                </T>
            ) : null}
        </View>
    );
}

/** Put back the files a rewind restored (`undo` from its result; without it, the session's last restore). */
async function undoRestore(s: OpenSession, undo?: string): Promise<boolean> {
    try {
        const r = await s.machine.call("session.rewindUndo", { id: s.id, ...(undo ? { undo } : {}) }, LONG_MS);
        const f = r.failed[0];
        if (f) say(r.failed.length === 1 ? `Couldn't put back ${f.path}: ${f.error}` : `Couldn't put back ${plural(r.failed.length, "file")}`, "error");
        else if (r.restored.length) say(`Put back ${plural(r.restored.length, "file")}`);
    } catch (e) {
        // Nothing to undo, or a response running: a note, not an error.
        say(errText(e, "Couldn't undo"));
    }
    return true;
}
