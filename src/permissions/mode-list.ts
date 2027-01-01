// Imported by the clients as well as the server. Keep loading the user's settings
// and terminal styling outside this module.
import { baseCli } from "../backends/cli-id";

export const PERMISSION_MODES = ["default", "acceptEdits", "plan", "auto", "bypassPermissions"] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

export const MODE_LABELS: Record<PermissionMode, { label: string; description: string }> = {
    default: { label: "Manual", description: "Ask before edits and commands" },
    acceptEdits: { label: "Accept edits", description: "Edit workspace files without asking" },
    plan: { label: "Plan", description: "Plan first; change nothing until approved" },
    auto: { label: "Auto", description: "A reviewer model approves routine actions" },
    bypassPermissions: { label: "Bypass", description: "Run everything without asking (sandboxes only)" },
};

/** OpenCode has no reviewer, so no Auto (AgentCliDef.caps.autoReviewer, which the clients don't load). */
const noAuto = (provider?: string) => baseCli(provider) === "opencode";

/** The modes a session on this provider's model can be put in. */
export const modesFor = (provider?: string): readonly PermissionMode[] => (noAuto(provider) ? PERMISSION_MODES.filter((m) => m !== "auto") : PERMISSION_MODES);

/** The mode a session set to `mode` runs in on this provider: Accept edits for an Auto it doesn't have, the most that runs unasked there. */
export const modeOn = (mode: PermissionMode, provider?: string): PermissionMode => (mode === "auto" && noAuto(provider) ? "acceptEdits" : mode);

/** Shift+Tab and the default-mode picker use this same order. */
export function nextMode(current: PermissionMode, allowBypass: boolean, provider?: string): PermissionMode {
    const modes = modesFor(provider);
    const next = modes[modes.indexOf(current) + 1] ?? "default";
    return modeAllowed(next, allowBypass);
}

/** Only entering Bypass requires consulting the user's settings. */
export function canEnterMode(current: PermissionMode, next: PermissionMode, bypass: () => boolean): boolean {
    return next !== "bypassPermissions" || next === current || bypass();
}

/**
 * `mode` as a session runs in it: Manual for a Bypass that isn't turned on (`bypassOn`). What a session starts in
 * (Runtime) and what's shown as the default before there's one (the GUI's settings) both come through here, so they
 * can't name different modes.
 */
export function modeAllowed(mode: PermissionMode, bypassOn: boolean): PermissionMode {
    return mode === "bypassPermissions" && !bypassOn ? "default" : mode;
}
