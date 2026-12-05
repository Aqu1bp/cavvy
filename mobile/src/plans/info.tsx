// A plan's details (session.planInfo), for its sheets: asked of its session's
// machine, with a quiet spinner if that takes a while, and the machine's
// message (and a way out) if it can't be had: the plan isn't there any more,
// the machine isn't connected.

import { useEffect, useState } from "react";
import { View } from "react-native";
import { Loading } from "../ui/Loading";
import { router } from "expo-router";
import type { PlanInfo } from "@shared/protocol";
import { openSession } from "../state/app";
import { Button } from "../ui/Button";
import { T } from "../ui/Text";
import { usePalette } from "../ui/theme";

/** The plan's details, asked of its session's machine: a quiet spinner if that takes a while, its message if it can't. */
export function usePlanInfo(sessionKey: string, toolId?: string) {
    const [info, setInfo] = useState<PlanInfo>();
    const [error, setError] = useState<string>();
    const [slow, setSlow] = useState(false);
    useEffect(() => {
        const s = openSession(sessionKey);
        if (!s) return setError("This session's machine isn't connected");
        let live = true;
        const t = setTimeout(() => live && setSlow(true), 300);
        s.machine
            .call("session.planInfo", { id: s.id, ...(toolId ? { toolId } : {}) })
            .then(
                (r) => live && setInfo(r),
                (e: Error) => live && setError(e.message || "Couldn't open the plan"),
            )
            .finally(() => clearTimeout(t));
        return () => {
            live = false;
            clearTimeout(t);
        };
    }, [sessionKey, toolId]);
    return { info, error, slow };
}

/** What's shown while the plan's details come, or why they didn't. */
export function PlanPending({ error, slow }: { error?: string; slow: boolean }) {
    const p = usePalette();
    if (error)
        return (
            <View style={{ paddingHorizontal: 20, paddingTop: 6, paddingBottom: 8, gap: 14 }}>
                <T v="sub" tone="fg3">
                    {error}
                </T>
                <Button label="Close" onPress={() => router.back()} />
            </View>
        );
    return slow ? <Loading color={p.fg3} style={{ padding: 30 }} /> : <View style={{ height: 80 }} />;
}
