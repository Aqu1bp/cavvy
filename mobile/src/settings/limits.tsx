// A machine's plan limits in a line each, under its row in Settings: "Claude
// Max: 62% of the 5-hour limit", over a thin bar, as the desktop rail says it
// (railFoot). What the machine last reported (its Usage page asks the CLIs
// afresh); nothing until it has reported a plan.

import { useEffect, useState } from "react";
import { View } from "react-native";
import type { PlanLimits } from "@shared/protocol";
import type { Machine } from "../state/machine";
import { ProviderIcon } from "../ui/ProviderIcon";
import { T } from "../ui/Text";
import { useNow } from "../ui/useNow";
import { usePalette } from "../ui/theme";
import { keep, keptValue, useOpen, useProviders } from "./data";
import { Bar } from "./kit";
import { machinePlans, wireLimits, withLimit } from "./plan-limits";

/** A machine's plan limits, as it last reported them (kept a while), followed as it reports more. */
export function usePlanLimits(m: Machine | undefined): PlanLimits[] | undefined {
    const key = `${m?.id}|limits`;
    const [plans, setPlans] = useState<PlanLimits[] | undefined>(() => keptValue(key));
    useEffect(() => {
        if (!m) return;
        setPlans(keptValue(key));
        const got = (list: PlanLimits[]) => {
            const read = wireLimits(list);
            keep(key, read);
            setPlans(read);
        };
        const off = m.onOpen(() => void m.call("limits.get", {}).then(got, () => undefined));
        const offEv = m.on((ev) => {
            if (ev.type !== "limits") return;
            setPlans((all) => {
                const next = withLimit(all, ev.limits);
                keep(key, next);
                return next;
            });
        });
        return () => {
            off();
            offEv();
        };
    }, [m, key]);
    return plans;
}

export function MachineLimits({ m }: { m: Machine }) {
    const p = usePalette();
    const open = useOpen(m);
    const now = useNow(60_000);
    const plans = usePlanLimits(m);
    const providers = useProviders(m).data;
    const shown = machinePlans(plans ?? [], providers ?? [], now);
    if (!shown.length) return null;
    return (
        // What a machine that's away last said reads a step quieter.
        <View style={{ gap: 11, paddingTop: 2, paddingBottom: 14, opacity: open ? 1 : 0.62 }}>
            {shown.map((plan) => {
                const line = `${plan.name}: ${plan.line}`;
                return (
                    <View key={`${plan.provider}|${plan.accountId}`} accessible accessibilityLabel={line}>
                        <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                            <ProviderIcon id={plan.provider} size={13} />
                            <T v="sub" tone={plan.tone === "danger" ? "danger" : "fg2"} numberOfLines={1} style={{ flex: 1 }}>
                                {line}
                            </T>
                        </View>
                        <View style={{ marginTop: 6 }}>
                            <Bar pct={plan.pct ?? 0} color={plan.tone === "danger" ? p.danger : plan.tone === "warn" ? p.warn : p.fg2} />
                        </View>
                    </View>
                );
            })}
        </View>
    );
}
