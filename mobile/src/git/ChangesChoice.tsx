// The session menu's Changes, with what changed where the session works (+12 −3)
// once it's known, as the desktop's title-bar chip counts it (Header.tsx
// ChangesChip): in its own folder, This session once a turn has finished (else
// Uncommitted; its branch where it made the worktree it's in on a branch of its
// own), Cavvy's own record outside a repository; in another worktree, the view
// counted there (workView). Only the counts are asked for.

import { useEffect, useMemo } from "react";
import type { OpenSession } from "../state/app";
import { useStore } from "../state/store";
import { Choice } from "../ui/Choice";
import { usePalette } from "../ui/theme";
import { FileDiff } from "../ui/icons";
import { countsText, listing, load, sessionShown, type Place } from "./changes";
import { shownFor } from "../../../gui/src/lib/review-stack";
import { whereWorks, workView } from "../../../gui/src/lib/working-in";

/** A count this recent is shown as it is; an older one is asked for again as the menu opens. */
const FRESH_MS = 15_000;

export function ChangesChoice({ s, onPress }: { s: OpenSession; onPress: () => void }) {
    const p = usePalette();
    const agentIn = useStore(s.store, (x) => (x.view ? whereWorks(x.view.state)?.path : undefined));
    const counted = useStore(s.store, (x) => (x.view ? workView(x.view.state) : "session"));
    const ownBranch = useStore(s.store, (x) => !!x.view?.state.ownBranch);
    const shown = useStore(sessionShown, (all) => all[s.key]);
    const place: Place = useMemo(
        () => (agentIn ? { scope: counted, worktree: agentIn, summary: true } : { scope: ownBranch ? "branch" : shownFor("session", shown), summary: true }),
        [agentIn, counted, ownBranch, shown],
    );
    const git = useMemo(() => listing(s.key, place), [s, place]);
    const noRepo = useStore(git, (x) => x.answer?.repo === false);
    const edits = useMemo(() => listing(s.key, { scope: "cavvy" }), [s]);
    const counts = noRepo ? edits : git;
    const added = useStore(counts, (x) => x.answer?.added);
    const removed = useStore(counts, (x) => x.answer?.removed);
    useEffect(() => {
        const st = noRepo ? edits : git;
        if (s.machine.open && Date.now() - st.get().at > FRESH_MS) void load(s, noRepo ? { scope: "cavvy" } : place);
    }, [s, git, noRepo]);
    return <Choice label="Changes" detail={countsText(added, removed) || undefined} icon={<FileDiff size={20} color={p.fg2} />} onPress={onPress} />;
}
