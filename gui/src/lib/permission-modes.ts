import { MODE_LABELS, type PermissionModeId, type ImplementMode } from "@shared/protocol";

const modes = Object.keys(MODE_LABELS) as PermissionModeId[];

// The menu explains how to enable bypass. Settings and Shift-Tab skip it while disabled.
function choices(bypass: boolean) {
    return modes.map((id) => {
        const off = id === "bypassPermissions" && !bypass;
        return { id, name: MODE_LABELS[id].label, detail: off ? "Turn on “Allow bypass mode” in Settings first." : MODE_LABELS[id].description, off: off || undefined };
    });
}

let all: ReturnType<typeof choices> | undefined, limited: typeof all;
export function permissionModes(bypass = false) {
    return bypass ? (all ??= choices(true)) : (limited ??= choices(false));
}

export const enabledModes = (bypass = false) => permissionModes(bypass).filter((m) => !m.off);

export function nextMode(current: PermissionModeId, bypass: boolean): PermissionModeId {
    const cycle = enabledModes(bypass);
    return cycle[(cycle.findIndex((m) => m.id === current) + 1) % cycle.length]!.id;
}

/** Options offered when the user starts a session from an approved plan. */
export const MODE_CHOICES: Record<ImplementMode, { label: string; hint: string }> = {
    acceptEdits: { label: "Auto-accept edits", hint: "Edits files without asking; asks before commands" },
    default: { label: "Ask for edits", hint: "Asks before edits, commands and other changes" },
    auto: { label: "Auto mode", hint: "A reviewer model approves routine actions; risky ones ask" },
};
