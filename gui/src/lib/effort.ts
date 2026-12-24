// Reasoning effort as a slider with a stop per level: which levels a model takes, and how the
// keyboard and the pointer move along them. Shared by the composer's effort
// popover and Settings → General.

import type { EffortLevel, ModelSummary } from "@shared/protocol";

export interface Effort {
    id: EffortLevel;
    label: string;
    /** 1 (low) to 5 (max): how many of the glyph's five bars fill. */
    lv: number;
    /** What picking it means, where its name doesn't say. */
    tip?: string;
}

export const EFFORTS: Effort[] = [
    { id: "low", label: "Low", lv: 1 },
    { id: "medium", label: "Medium", lv: 2 },
    { id: "high", label: "High", lv: 3 },
    { id: "xhigh", label: "Extra high", lv: 4 },
    { id: "max", label: "Max", lv: 5 },
    // Not a step up from max: a switch of its own beside the steps, on a model that lists it (effortLevels).
    { id: "persistent", label: "Persistent", lv: 5, tip: "Keeps at long tasks, higher usage" },
];

export const effortOf = (id: EffortLevel | undefined): Effort | undefined => EFFORTS.find((e) => e.id === id);

/** Whether the model has a reasoning control at all. */
export function takesEffort(m: Pick<ModelSummary, "supportsReasoning" | "effortLevels"> | undefined): boolean {
    return Boolean(m?.supportsReasoning || m?.effortLevels?.length);
}

/** The levels the model takes (what the server sends as effortLevels); a model that names none takes every step (not persistent). */
export function effortLevels(m: Pick<ModelSummary, "effortLevels"> | undefined): Effort[] {
    const only = m?.effortLevels;
    return only?.length ? EFFORTS.filter((e) => only.includes(e.id)) : EFFORTS.filter((e) => e.id !== "persistent");
}

/** The steps the slider has: persistent has a switch of its own. */
export const effortSteps = (m: Pick<ModelSummary, "effortLevels"> | undefined): Effort[] => effortLevels(m).filter((e) => e.id !== "persistent");

/** The step the slider is at. With persistent on, the one turning it off goes back to: what was set `before`, else the model's own. */
export function effortStep(m: Pick<ModelSummary, "effortLevels" | "defaultEffort"> | undefined, id: EffortLevel | undefined, before: EffortLevel | undefined): EffortLevel | undefined {
    if (id !== "persistent") return id;
    const steps = effortSteps(m);
    return [before, m?.defaultEffort, "medium"].find((e) => steps.some((s) => s.id === e)) as EffortLevel | undefined ?? steps[0]?.id;
}

/** The effort `m` runs at with `id` set: persistent, kept from another model, is this one's default where it isn't offered. */
export function effortOn(m: Pick<ModelSummary, "effortLevels"> | undefined, id: EffortLevel | undefined): EffortLevel | undefined {
    return id === "persistent" && !m?.effortLevels?.includes(id) ? undefined : id;
}

/**
 * The effort new sessions start with, as Settings shows it, and whether the default model (`s.model`, else the automatic
 * one) offers persistent. Until the models are listed, as it's set.
 */
export function savedEffort(models: ModelSummary[], s: { model?: string; autoModel?: string; effort?: EffortLevel }): { value?: EffortLevel; persistent: boolean } {
    const m = models.find((x) => x.ref === (s.model ?? s.autoModel));
    const value = models.length ? effortOn(m, s.effort) : s.effort;
    return { value, persistent: (effortOn(m, "persistent") ?? value) === "persistent" };
}

/**
 * Where a key moves the selection along `n` bars from `at` (-1: none picked yet),
 * or undefined for a key the bars don't take. Arrows step, Home/End jump to
 * the ends, and 1–n pick a bar directly.
 */
export function effortKey(e: Pick<KeyboardEvent, "key" | "metaKey" | "ctrlKey" | "altKey">, at: number, n: number): number | undefined {
    if (!n || e.metaKey || e.ctrlKey || e.altKey) return undefined;
    const step = ({ ArrowRight: 1, ArrowUp: 1, ArrowLeft: -1, ArrowDown: -1 } as Record<string, number>)[e.key];
    if (step) return Math.max(0, Math.min(n - 1, at < 0 ? (step > 0 ? 0 : n - 1) : at + step));
    if (e.key === "Home") return 0;
    if (e.key === "End") return n - 1;
    if (/^[1-9]$/.test(e.key) && Number(e.key) <= n) return Number(e.key) - 1;
    return undefined;
}

/**
 * The stop nearest a pointer at `x` on a track spanning `left` to `left + width`, with `n` stops
 * spread evenly from `inset` in from one end to `inset` in from the other (where the thumb's middle can go).
 */
export function effortAt(x: number, left: number, width: number, n: number, inset = 0): number {
    const span = width - 2 * inset;
    if (n <= 1 || span <= 0) return 0;
    return Math.max(0, Math.min(n - 1, Math.round(((x - left - inset) / span) * (n - 1))));
}

/**
 * The effort word beside a model's name in the picker: its level ("high"), or "default" when none is set, but not a
 * word the name already says (Claude Code's model "Default (recommended)" isn't followed by "default").
 */
export function effortBeside(name: string, id: EffortLevel | undefined): string | undefined {
    const word = effortOf(id)?.id ?? "default";
    return new RegExp(`\\b${word}\\b`, "i").test(name) ? undefined : word;
}
