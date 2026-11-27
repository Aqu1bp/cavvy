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
import { errText, isBusy, LONG_MS } from "../control/actions";
import { Late, Note } from "../control/bits";
import { Button } from "../ui/Button";
import { markShown } from "../ui/perf";
import { SHEET_TOP, SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, radius, usePalette } from "../ui/theme";
import { AlertTriangle, ChevronLeft, ChevronRight, FileMinus2, FilePen } from "../ui/icons";

/** "Claude Code", "Claude Code and Codex". */
const names = (backends: string[]) => backends.join(" and ");

/** What answering the prompt changed in files, as far as Cavvy knows. */
function changedLabel(t: RewindTargetInfo): string {
    if (t.forked) return "from before the fork";
    // Claude Code and Codex change files with their own tools: Cavvy doesn't see what they did.
    const untracked = t.backends?.length ? `${names(t.backends)} changes not tracked` : undefined;
    if (!t.tracked) return untracked ?? "files not tracked";
    if (t.files) return untracked ? `${plural(t.files, "file")} changed · ${untracked}` : `${plural(t.files, "file")} changed`;
    return untracked ?? "no file changes";
}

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
    const busy = useStore(s.store, (x) => isBusy(x.view?.state));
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
            const f = r.failed[0];
            if (f) say(r.failed.length === 1 ? `Couldn't restore ${f.path}: ${f.error}` : `Couldn't restore ${plural(r.failed.length, "file")}`, "error");
            else say(code && r.restored.length ? `Restored ${plural(r.restored.length, "file")}${conversation ? " and the conversation" : ""}` : "Rewound the conversation");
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
                    <T v="sub" tone="fg3" style={{ paddingHorizontal: 20, paddingBottom: 6 }}>
                        Go back to before one of your prompts
                    </T>
                    {targets.map((t) => (
                        <TargetRow key={t.index} t={t} onPress={choose} />
                    ))}
                </>
            );
    } else {
        body = (
            <View style={{ paddingHorizontal: 20, gap: 14 }}>
                <T v="sub" tone="fg3">
                    Back to before this prompt
                </T>
                {target ? (
                    <View style={{ alignSelf: "flex-end", maxWidth: "85%", backgroundColor: p.bubble, borderRadius: 20, paddingHorizontal: 15, paddingVertical: 10 }}>
                        <T v="body" numberOfLines={4}>
                            {promptPreview(target.text) || "(empty prompt)"}
                        </T>
                    </View>
                ) : null}
                {blocked ? (
                    <T v="sub" tone="fg3">
                        {blocked}
                    </T>
                ) : planError ? (
                    <View style={{ gap: 14, alignItems: "flex-start" }}>
                        <T v="sub" tone="fg3">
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
                    {chosen === undefined ? <SheetHeader title="Rewind" /> : <BackHeader title="Rewind" onBack={() => setChosen(undefined)} />}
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
                        paddingHorizontal: 18,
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

/** A sheet's top with a way back to the step before (Sheet.tsx's, with back in place of close). */
function BackHeader({ title, onBack }: { title: string; onBack: () => void }) {
    const p = usePalette();
    return (
        <View style={{ height: 52, marginTop: SHEET_TOP, marginBottom: 6, marginHorizontal: 16, flexDirection: "row", alignItems: "center" }}>
            <Tap
                accessibilityRole="button"
                accessibilityLabel="Back"
                onPress={onBack}
                style={{ width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center", backgroundColor: p.sheet2, borderWidth: hairline, borderColor: p.ctlStroke }}
            >
                <ChevronLeft size={22} color={p.fg} strokeWidth={2} style={{ marginLeft: -2 }} />
            </Tap>
            <View pointerEvents="none" style={{ position: "absolute", left: 56, right: 56, alignItems: "center" }}>
                <T v="title" numberOfLines={1} accessibilityRole="header">
                    {title}
                </T>
            </View>
        </View>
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
            accessibilityLabel={`${text}, ${detail}`}
            onPress={() => onPress(t.index)}
            style={{ flexDirection: "row", alignItems: "center", gap: 12, paddingHorizontal: 20, minHeight: 56, paddingVertical: 10 }}
        >
            <View style={{ flex: 1, gap: 2 }}>
                <T v="row" numberOfLines={2}>
                    {text}
                </T>
                <T v="meta" tone="fg3" numberOfLines={1}>
                    {detail}
                </T>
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
    return (
        <View style={{ gap: 12 }}>
            {plan.forked ? warn("Files changed before the fork can only be restored in the original session.") : null}
            {plan.backends?.length ? warn(`What ${names(plan.backends)} changed in files isn't undone${plan.restore.length ? ", except in the files below" : ""}. Use git for that.`) : null}
            {plan.restore.length ? (
                <View style={{ gap: 8 }}>
                    <T v="small" tone="fg2">
                        Cavvy changed {plural(plan.restore.length, "file")} {plan.forked ? "in this session since the fork" : "since then"}:
                    </T>
                    {plan.restore.map((r) => (
                        <View key={r.path} style={{ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 24 }}>
                            {r.action === "delete" ? <FileMinus2 size={15} color={p.danger} /> : <FilePen size={15} color={p.fg3} />}
                            <T v="code" mono numberOfLines={1} ellipsizeMode="head" style={{ flex: 1 }}>
                                {r.path}
                            </T>
                            {r.outside ? (
                                <T v="tiny" tone="warn" weight="600">
                                    changed outside
                                </T>
                            ) : null}
                            <T v="meta" tone="fg3">
                                {r.action === "delete" ? "delete" : "restore"}
                            </T>
                        </View>
                    ))}
                </View>
            ) : (
                <T v="small" tone="fg3">
                    {plan.forked
                        ? "No file changes to undo since the fork."
                        : plan.tracked
                          ? plan.backends?.length
                              ? "Cavvy made no file changes to undo since then."
                              : "No file changes to undo since then."
                          : "File changes from then can't be undone."}
                </T>
            )}
            {plan.skipped.map((k) => warn(`${k.path}: ${k.reason}`, k.path))}
            <T v="meta" tone="fg3">
                Changes made by shell commands aren't undone.
            </T>
        </View>
    );
}
