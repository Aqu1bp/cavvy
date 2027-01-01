import type { EditorInfo, GuiSettings } from "@shared/protocol";
import { AUTO_SETTLE_DAYS } from "@shared/auto-settle";
import { EFFORTS } from "./effort";
import { FOLLOW_UPS, isFollowUp } from "../../../src/agent/queue";
export { followUpFor } from "../../../src/agent/queue";
export { autoSettleDays, DEFAULT_AUTO_SETTLE_DAYS } from "@shared/auto-settle";

export const FOLLOW_UP_OPTIONS = FOLLOW_UPS.map((value) => ({
    value, label: value === "steer" ? "Steer the current turn" : "Queue for after it",
}));

export function followUpChange(value: string) {
    if (isFollowUp(value)) return { followUpBehavior: value };
}

export const SETTLE_OPTIONS = AUTO_SETTLE_DAYS.map((days) => ({
    value: String(days), label: !days ? "Off" : days === 1 ? "1 day" : `${days} days`,
}));

export function settleChange(value: string) {
    const days = AUTO_SETTLE_DAYS.find((n) => String(n) === value);
    if (days !== undefined) return { autoSettleDays: days };
}

/** Keep the chosen editor listed even if it's gone. Finder doesn't open at a line. */
export function editorOptions(all: readonly EditorInfo[], chosen?: string) {
    const options: { value: string; label: string; disabled?: boolean; note?: string }[] = [
        { value: "", label: chosen ? "None" : "Choose an editor", disabled: !chosen },
    ];
    for (const e of all) {
        if (!e.installed && e.id !== chosen) continue;
        const note = !e.installed ? "(not found)" : e.lines || e.id === "finder" ? undefined : "(without line numbers)";
        options.push({ value: e.id, label: e.name, note });
    }
    return options;
}

/** Show what works here, keeping the saved choice for when it's available. */
export function keepAwakeChoice(s: GuiSettings) {
    const disabled = s.keepAwakeUnavailable;
    return { checked: !disabled && s.keepAwake !== false, disabled, note: disabled ? "Not available on this computer." : undefined };
}

export function defaultEfforts(persistent: boolean) {
    return [
        { id: "", label: "Provider's default" },
        ...EFFORTS.filter((e) => e.id !== "persistent" || persistent).map(({ id, label }) => ({ id, label })),
    ];
}
