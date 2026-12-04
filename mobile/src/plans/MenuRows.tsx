// The session menu's rows for finding in it and for what it keeps working
// toward: Find, its plan (once it presented one), its goal (while one is set),
// and its schedules.

import { router } from "expo-router";
import type { SessionState } from "@shared/protocol";
import { openFind } from "../find/marks";
import { goalWord } from "../goal/GoalLine";
import { Choice } from "../ui/Choice";
import { usePalette } from "../ui/theme";
import { CalendarClock, ClipboardList, Goal, Search } from "../ui/icons";

const short = (s: string, n = 60) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);

export function SessionChoices({ sessionKey, state, open }: { sessionKey: string; state?: SessionState; open: (pathname: string, params?: Record<string, string>) => void }) {
    const p = usePalette();
    const schedules = state?.schedules?.length ?? 0;
    return (
        <>
            <Choice
                label="Find"
                icon={<Search size={20} color={p.fg2} />}
                onPress={() => {
                    router.back();
                    openFind(sessionKey);
                }}
            />
            {state?.plan ? (
                <Choice label="Plan" detail={short(state.plan.title || "Plan")} icon={<ClipboardList size={20} color={p.fg2} />} onPress={() => open("/plan", { tool: state.plan!.id })} />
            ) : null}
            {state?.goal ? <Choice label="Goal" detail={goalWord(state.goal)} icon={<Goal size={20} color={p.fg2} />} onPress={() => open("/goal")} /> : null}
            {state ? <Choice label="Schedules" count={schedules || undefined} icon={<CalendarClock size={20} color={p.fg2} />} onPress={() => open("/schedules")} /> : null}
        </>
    );
}
