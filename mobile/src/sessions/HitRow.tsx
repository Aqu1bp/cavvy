// A message found by Home's search, under the sessions whose titles match: the
// words around it as plain text with the match marked, then the session it's
// in, where, and when (the desktop's Messages rows). It opens the session at
// that message, with Find on what was searched.

import { memo, useMemo } from "react";
import { Text, View } from "react-native";
import { ago } from "../../../gui/src/lib/format";
import { plainSnippet } from "../../../gui/src/lib/plain-snippet";
import { machineById } from "../state/app";
import { useStore } from "../state/store";
import { findBg, openFind } from "../find/marks";
import { T } from "../ui/Text";
import { Tap } from "../ui/Tap";
import { usePalette } from "../ui/theme";
import { clock } from "../ui/useNow";
import { Bot, User } from "../ui/icons";
import { goToSession, prefetch } from "./SessionRow";
import type { Hit } from "./search";

export const HitRow = memo(function HitRow({ hit }: { hit: Hit }) {
    const p = usePalette();
    const m = machineById(hit.machineId);
    const sn = useMemo(() => plainSnippet(hit.snippet, hit.match), [hit.snippet, hit.match]);
    const when = useStore(clock, (now) => ago(hit.at, now));
    const where = [hit.title || "Untitled", m?.kind === "server" ? `${m.name} · ${hit.projectName}` : hit.projectName, hit.archived ? "archived" : undefined, when].filter(Boolean).join(" · ");
    const Icon = hit.role === "user" ? User : Bot;
    return (
        <Tap
            feedback="fill"
            accessibilityRole="button"
            accessibilityLabel={`${sn.text}. ${where}`}
            onPressIn={() => prefetch(hit.sessionKey)}
            onPress={() => {
                openFind(hit.sessionKey, hit.query, { seg: hit.seg, index: hit.index, role: hit.role });
                goToSession(hit.sessionKey);
            }}
            style={{ flexDirection: "row", alignItems: "flex-start", gap: 16, paddingLeft: 26, paddingRight: 22, paddingVertical: 12 }}
        >
            <View style={{ width: 22, height: 24, alignItems: "center", justifyContent: "center" }}>
                <Icon size={18} color={p.fg3} strokeWidth={1.9} />
            </View>
            <View style={{ flex: 1, gap: 3 }}>
                <T v="row" numberOfLines={2} style={{ fontSize: 16.5, lineHeight: 22 }}>
                    {sn.match ? (
                        <>
                            {sn.text.slice(0, sn.match[0])}
                            <Text style={{ backgroundColor: findBg(p) }}>{sn.text.slice(sn.match[0], sn.match[1])}</Text>
                            {sn.text.slice(sn.match[1])}
                        </>
                    ) : (
                        sn.text
                    )}
                </T>
                <T v="sub" tone="fg3" numberOfLines={1}>
                    {where}
                </T>
            </View>
        </Tap>
    );
});
