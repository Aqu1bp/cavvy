// While a session's sub-agents or background commands run, a quiet pill under
// its title says how many ("2 agents running"), as the desktop's side panel
// counts them on its Agents and Commands tabs; it opens their list. It floats
// in the band the title already shades, so the conversation doesn't move for it.

import { View } from "react-native";
import { router } from "expo-router";
import Animated, { FadeIn, FadeOut } from "react-native-reanimated";
import { plural } from "../../../gui/src/lib/format";
import type { OpenSession } from "../state/app";
import { lift } from "../ui/Glass";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { hairline, usePalette } from "../ui/theme";
import { running, useWork } from "./state";

export function LiveWork({ s, top }: { s: OpenSession; top: number }) {
    const p = usePalette();
    const work = useWork(s);
    const agents = running(work.agents);
    const commands = running(work.commands);
    const asks = work.agents.some((r) => r.status === "waiting");
    if (!agents && !commands) return null;
    const text = agents && commands ? `${plural(agents, "agent")}, ${plural(commands, "task")} running` : agents ? `${plural(agents, "agent")} running` : `${plural(commands, "task")} running`;
    return (
        <Animated.View entering={FadeIn.duration(180)} exiting={FadeOut.duration(140)} pointerEvents="box-none" style={{ position: "absolute", top: top + 8, left: 0, right: 0, alignItems: "center" }}>
            <Tap
                accessibilityRole="button"
                accessibilityLabel={text}
                hitSlop={8}
                onPress={() => router.push({ pathname: (agents ? "/agents" : "/background") as never, params: { key: s.key } })}
                style={[
                    {
                        flexDirection: "row",
                        alignItems: "center",
                        gap: 7,
                        height: 32,
                        paddingHorizontal: 13,
                        borderRadius: 16,
                        backgroundColor: p.ctl,
                        borderWidth: hairline,
                        borderColor: p.cardStroke,
                    },
                    lift(p, 4),
                ]}
            >
                <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: asks ? p.warn : p.working }} />
                <T v="meta" weight="500" tone="fg2">
                    {text}
                </T>
            </Tap>
        </Animated.View>
    );
}
