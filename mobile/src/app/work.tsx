// A turn's work, from its line in the conversation: each step, one under
// another (a whole finished turn, or one run of a turn still going, kept up to
// date as it runs). A step opens its details.

import { useEffect, useMemo } from "react";
import { useLocalSearchParams } from "expo-router";
import { summarize } from "../../../gui/src/lib/run-summary";
import { workedLabel, workSegments } from "../../../gui/src/lib/live-line";
import { quietBlocks, quietWake, shownBlocks } from "../../../gui/src/lib/notices";
import { openSession, type LiveSession } from "../state/app";
import { Store, useStore } from "../state/store";
import { groupBlocks, type Item } from "../transcript/group";
import { turnOf } from "../work/state";
import { Steps, stepsOf } from "../transcript/Work";
import { markShown } from "../ui/perf";
import { SheetScroll } from "../ui/Sheet";
import { T } from "../ui/Text";

const NONE = new Store<LiveSession>({ loading: true });

export default function Work() {
    const { key: raw, turn: turnId, seg } = useLocalSearchParams<{ key: string; turn: string; seg?: string }>();
    const key = decodeURIComponent(raw ?? "");
    const s = openSession(key);
    // A turn of the session, or a sub-agent shown as one (its own view's "Worked for…").
    const turn = useStore(s?.store ?? NONE, (x) => (x.view ? turnOf(x.view, turnId ?? "") : undefined));
    useEffect(() => markShown("steps"), []);
    const { title, items } = useMemo(() => {
        if (!turn) return { title: "", items: [] as Item[] };
        const all = groupBlocks(quietBlocks(shownBlocks(turn.blocks), quietWake(turn.prompt), true));
        if (seg === undefined || seg === "all") return { title: workedLabel(turn.startedAt, turn.endedAt) ?? "Work", items: all };
        const one = workSegments(all)[Number(seg)];
        const its = one?.kind === "work" ? one.items : [];
        return { title: summarize(its.flatMap((it) => (it.kind === "activity" ? it.tools : []))) || "Work", items: its };
    }, [turn, seg]);
    const steps = useMemo(() => stepsOf(items), [items]);
    return (
        <SheetScroll title={title}>
            {steps.length ? (
                    <Steps steps={steps} sessionKey={key} turnId={turnId ?? ""} />
                ) : (
                    <T v="small" tone="fg3" style={{ paddingHorizontal: 20, paddingVertical: 16 }}>
                        No steps
                    </T>
            )}
        </SheetScroll>
    );
}
