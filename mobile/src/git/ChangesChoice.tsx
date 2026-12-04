// The session menu's Changes, with what changed where the agent works (+12 −3)
// once it's known, as the desktop's title-bar chip counts it: git's uncommitted
// changes in the session's folder (Cavvy's own record outside a repository), or
// the branch of the worktree the agent works in.

import { useEffect, useMemo } from "react";
import type { OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { Choice } from "../ui/Choice";
import { usePalette } from "../ui/theme";
import { FileDiff } from "../ui/icons";
import { countsText, listing, load, type Place } from "./changes";

/** A count this recent is shown as it is; an older one is asked for again as the menu opens. */
const FRESH_MS = 15_000;

export function ChangesChoice({ s, onPress }: { s: OpenSession; onPress: () => void }) {
    const p = usePalette();
    const agentIn = useStore(s.store, (x) => x.view?.state.workingIn?.path);
    const place: Place = useMemo(() => (agentIn ? { scope: "branch", worktree: agentIn } : { scope: "uncommitted" }), [agentIn]);
    const git = useMemo(() => listing(s.key, place), [s, place]);
    const noRepo = useStore(git, (x) => x.answer?.repo === false);
    const edits = useMemo(() => listing(s.key, { scope: "cavvy" }), [s]);
    const shown = noRepo ? edits : git;
    const added = useStore(shown, (x) => x.answer?.added);
    const removed = useStore(shown, (x) => x.answer?.removed);
    useEffect(() => {
        const st = noRepo ? edits : git;
        if (s.machine.open && Date.now() - st.get().at > FRESH_MS) void load(s, noRepo ? { scope: "cavvy" } : place);
    }, [s, git, noRepo]);
    return <Choice label="Changes" detail={countsText(added, removed) || undefined} icon={<FileDiff size={20} color={p.fg2} />} onPress={onPress} />;
}
