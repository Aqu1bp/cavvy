import type { Settings } from "./settings";

/** Order in the pickers and in the terminal's /config cycle. */
export const IDLE_COMPACTION = [
    { value: "hour", label: "After an hour away", setting: true },
    { value: "always", label: "After five minutes too", setting: "always" },
    { value: "off", label: "Off", setting: false },
] as const;

type Choice = (typeof IDLE_COMPACTION)[number]["value"];
type Options = Pick<Settings, "autoCompact" | "idleCompaction">;

/** Undefined while automatic compaction is off. Keep the person's choice for when it's on again. */
export function idleChoice(s: Options): Choice | undefined {
    if (s.autoCompact === false) return undefined;
    return s.idleCompaction === false ? "off" : s.idleCompaction === "always" ? "always" : "hour";
}

/** The wire uses true to reset the choice, since JSON would omit undefined. */
export function idleChange(s: Options, choice: string) {
    if (!idleChoice(s)) return;
    const item = IDLE_COMPACTION.find((c) => c.value === choice);
    if (item) return { idleCompaction: item.setting };
}

export function savedIdleCompaction(value: unknown) {
    return value === "always" || value === false ? value : undefined;
}
