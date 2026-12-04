// The choices of a machine's General settings, worded as the desktop's (gui/src/components/Settings.tsx).

import type { GuiSettings } from "@shared/protocol";

export const FOLLOW_UP = [
    { id: "steer", label: "Steer the current turn", short: "Steer" },
    { id: "queue", label: "Queue for after it", short: "Queue" },
] as const;

export const IDLE = [
    { id: "hour", label: "After an hour away" },
    { id: "always", label: "After five minutes too" },
    { id: "off", label: "Off" },
] as const;

export const WEB_SEARCH = [
    { id: "auto", label: "Automatic" },
    { id: "anthropic", label: "Anthropic (built in)" },
    { id: "brave", label: "Brave" },
    { id: "tavily", label: "Tavily" },
    { id: "duckduckgo", label: "DuckDuckGo" },
    { id: "off", label: "Off" },
] as const;

/** Compact while idle, as it stands: off too when compacting is off altogether. */
export const idleOf = (s: GuiSettings | undefined) => (s?.autoCompact === false || s?.idleCompaction === false ? "off" : s?.idleCompaction === "always" ? "always" : "hour");

/** The model settings of General, with what each says when it's left to the machine (the desktop's words). */
export const MODEL_KEYS = {
    model: { title: "Model", empty: "Automatic" },
    smallModel: { title: "Small model", empty: "Provider's small default" },
    reviewModel: { title: "Auto-mode reviewer", empty: "Sonnet 5.5, or the session's model" },
} as const;

export type ModelKey = keyof typeof MODEL_KEYS;
