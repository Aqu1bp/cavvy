// A plan the session presented, to read whole (the desktop's plan dialog,
// gui/src/components/PlanDialogs.tsx): its title, Save and New worktree pinned
// at the top with it, Copy beside the title, then the plan. Opened from its
// card in the conversation and from the session's menu.

import { useEffect } from "react";
import { ScrollView, View } from "react-native";
import { useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import * as Clipboard from "expo-clipboard";
import { say } from "../state/app";
import { PlanPending, usePlanInfo } from "../plans/info";
import { openPlanForm } from "../plans/PlanCard";
import { Markdown } from "../transcript/Markdown";
import { Button } from "../ui/Button";
import { markShown } from "../ui/perf";
import { SheetHeader } from "../ui/Sheet";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { Copy, FolderGit2, Save } from "../ui/icons";

export default function PlanSheet() {
    const { key: raw, tool } = useLocalSearchParams<{ key: string; tool?: string }>();
    const sessionKey = decodeURIComponent(raw ?? "");
    const p = usePalette();
    const insets = useSafeAreaInsets();
    const { info, error, slow } = usePlanInfo(sessionKey, tool);
    useEffect(() => markShown("plan sheet"), []);
    const copy = info ? (
        <Tap
            accessibilityRole="button"
            accessibilityLabel="Copy plan"
            onPress={() => void Clipboard.setStringAsync(info.plan).then(() => say("Copied the plan"))}
            style={{ width: 42, height: 42, borderRadius: 21, alignItems: "center", justifyContent: "center", backgroundColor: p.sheet2, borderWidth: hairline, borderColor: p.ctlStroke }}
        >
            <Copy size={18} color={p.fg} strokeWidth={2} />
        </Tap>
    ) : undefined;
    return (
        // The sheet's own scroller, its top (title and actions) pinned while the plan scrolls under it.
        <ScrollView style={{ backgroundColor: p.sheet }} stickyHeaderIndices={[0]} contentContainerStyle={{ paddingBottom: insets.bottom + 24 }}>
            <View collapsable={false} style={{ backgroundColor: p.sheet, paddingBottom: info ? 12 : 0 }}>
                <SheetHeader title={info?.title || "Plan"} right={copy} />
                {info ? (
                    <View style={{ paddingHorizontal: 20, gap: 10 }}>
                        {info.pending ? (
                            <T v="sub" tone="warn">
                                Waiting for your review
                            </T>
                        ) : null}
                        <View style={{ flexDirection: "row", gap: 8 }}>
                            <Button label="Save" icon={<Save size={17} color={p.fg} strokeWidth={1.9} />} onPress={() => openPlanForm(sessionKey, info.id, "save", true)} style={{ flex: 1 }} />
                            <Button
                                kind="ink"
                                label="New worktree"
                                icon={<FolderGit2 size={17} color={p.inkFg} strokeWidth={1.9} />}
                                disabled={!info.git}
                                onPress={() => openPlanForm(sessionKey, info.id, "worktree", true)}
                                style={{ flex: 1.4 }}
                            />
                        </View>
                        {info.notGit ? (
                            <T v="meta" tone="fg3">
                                {info.notGit}
                            </T>
                        ) : null}
                    </View>
                ) : null}
            </View>
            {info ? (
                <View style={{ paddingHorizontal: 20, paddingTop: 10, borderTopWidth: hairline, borderTopColor: p.line }}>
                    <Markdown text={info.plan} size={16} />
                </View>
            ) : (
                <PlanPending error={error} slow={slow} />
            )}
        </ScrollView>
    );
}
