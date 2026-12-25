import type { PermissionMode } from "../permissions/modes";
import { theme } from "./ansi";

/** Each permission mode's colour in the terminal's footer. */
export const MODE_COLOR: Record<PermissionMode, (s: string) => string> = {
    default: theme.muted,
    acceptEdits: theme.acceptEdits,
    plan: theme.planMode,
    auto: theme.autoMode,
    bypassPermissions: theme.bypass,
};
