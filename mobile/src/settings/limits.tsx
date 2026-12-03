// A machine's plan limits in a line each, under its row in Settings: "Claude
// Max: 62% of the weekly limit, resets Thu", over a thin bar. What the machine
// last reported (its Usage page asks the CLIs afresh); nothing until it has
// reported a plan.

import { useEffect, useState } from "react";
import { View } from "react-native";
import { planLimitKey, type PlanLimits } from "@shared/protocol";
import { meterOf, planTitle, windowTone, windowWords } from "../../../gui/src/lib/limits";
import type { Machine } from "../state/machine";
import { ProviderIcon } from "../ui/ProviderIcon";
import { T } from "../ui/Text";
import { useNow } from "../ui/useNow";
import { usePalette } from "../ui/theme";
import { keep, keptValue, useOpen, useProviders } from "./data";
import { Bar } from "./kit";

export function MachineLimits({ m }: { m: Machine }) {
    const p = usePalette();
    const open = useOpen(m);
    const now = useNow(60_000);
    const key = `${m.id}|limits`;
    const [plans, setPlans] = useState<PlanLimits[] | undefined>(() => keptValue(key));
    const providers = useProviders(m).data;
    useEffect(() => {
        const got = (list: PlanLimits[]) => {
            keep(key, list);
            setPlans(list);
        };
        const off = m.onOpen(() => void m.call("limits.get", {}).then(got, () => undefined));
        const offEv = m.on((ev) => {
            if (ev.type !== "limits") return;
            const k = planLimitKey(ev.limits.provider, ev.limits.accountId);
            setPlans((all) => {
                const next = [...(all ?? []).filter((x) => planLimitKey(x.provider, x.accountId) !== k), ev.limits];
                keep(key, next);
                return next;
            });
        });
        return () => {
            off();
            offEv();
        };
    }, [m, key]);
    const shown = (plans ?? []).map((l) => ({ l, meter: meterOf(l, now) })).filter((x) => x.meter?.windows.length);
    if (!shown.length) return null;
    return (
        // What a machine that's away last said reads a step quieter.
        <View style={{ gap: 11, paddingTop: 2, paddingBottom: 14, opacity: open ? 1 : 0.62 }}>
            {shown.map(({ l, meter }) => {
                // The window nearest its limit says the most.
                const w = [...meter!.windows].sort((a, b) => Number(!!b.reached) - Number(!!a.reached) || (b.pct ?? -1) - (a.pct ?? -1))[0]!;
                const title = planTitle(
                    providers?.find((x) => x.id === l.provider),
                    l.accountId,
                    l.provider,
                ).title;
                const tone = windowTone(w);
                const words = windowWords(w.label);
                const said = w.reached ? `${words} limit reached` : w.pct !== undefined ? `${w.pct}% of the ${words} limit` : words;
                const when = w.reset ? `reset ${w.reset}` : w.resets ? `resets ${w.resets}` : undefined;
                const line = `${title}: ${[said, when].filter(Boolean).join(", ")}`;
                return (
                    <View key={planLimitKey(l.provider, l.accountId)} accessible accessibilityLabel={line}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                            <ProviderIcon id={l.provider} size={13} />
                            <T v="sub" tone={tone === "danger" ? "danger" : "fg2"} numberOfLines={1} style={{ flex: 1 }}>
                                {line}
                            </T>
                        </View>
                        <View style={{ marginTop: 6 }}>
                            <Bar pct={w.reset ? 0 : w.reached ? 100 : (w.pct ?? 0)} color={tone === "danger" ? p.danger : tone === "warn" ? p.warn : p.fg2} />
                        </View>
                    </View>
                );
            })}
        </View>
    );
}
