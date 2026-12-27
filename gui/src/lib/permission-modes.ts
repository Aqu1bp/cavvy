import type { ImplementMode } from "@shared/protocol";
import { MODE_LABELS, PERMISSION_MODES, modeAllowed } from "../../../src/permissions/mode-list";

export { nextMode } from "../../../src/permissions/mode-list";

// The menu explains how to enable bypass. Settings and Shift-Tab skip it while disabled.
function choices(bypass: boolean) {
    return PERMISSION_MODES.map((id) => {
        const off = modeAllowed(id, bypass) !== id;
        return { id, name: MODE_LABELS[id].label, detail: off ? "Turn on “Allow bypass mode” in Settings first." : MODE_LABELS[id].description, off: off || undefined };
    });
}

let all: ReturnType<typeof choices> | undefined, limited: typeof all;
export function permissionModes(bypass = false) {
    return bypass ? (all ??= choices(true)) : (limited ??= choices(false));
}

export const enabledModes = (bypass = false) => permissionModes(bypass).filter((m) => !m.off);

/** Options offered when the user starts a session from an approved plan. */
export const MODE_CHOICES: Record<ImplementMode, { label: string; hint: string }> = {
    acceptEdits: { label: "Auto-accept edits", hint: "Edits files without asking; asks before commands" },
    default: { label: "Ask for edits", hint: "Asks before edits, commands and other changes" },
    auto: { label: "Auto mode", hint: "A reviewer model approves routine actions; risky ones ask" },
};
