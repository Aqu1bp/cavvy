import { MODE_INFO, type PermissionMode } from "../permissions/modes";
import { theme } from "./ansi";

/** Terminal decoration for the mode names used in prompts and reminders. */
export const modeStyle = {
    default: { ...MODE_INFO.default, short: "manual", color: theme.muted, symbol: "" },
    acceptEdits: { ...MODE_INFO.acceptEdits, short: "accept edits", color: theme.acceptEdits, symbol: "⏵⏵" },
    plan: { ...MODE_INFO.plan, short: "plan mode", color: theme.planMode, symbol: "⏸" },
    auto: { ...MODE_INFO.auto, short: "auto mode", color: theme.autoMode, symbol: "⏵⏵" },
    bypassPermissions: { ...MODE_INFO.bypassPermissions, short: "bypass permissions", color: theme.bypass, symbol: "⏵⏵" },
} satisfies Record<PermissionMode, { short: string; color: (s: string) => string; symbol: string } & (typeof MODE_INFO)[PermissionMode]>;
