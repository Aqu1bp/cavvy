// A new session being set up: where it runs (the machine, a folder on it) and
// what runs it (the model, the mode). The new-session screen and the sheets it
// opens (machine, folder, model, mode) share it. The machine and the folder
// last started with are kept for next time.

import type { EffortLevel, ModelSummary, PermissionModeId, ProjectInfo } from "@shared/protocol";
import { readJson, writeJson } from "./persist";
import { Store } from "./store";
import { cwdOf, type Remembered } from "../sessions/last-folder";

export interface Draft {
    machineId?: string;
    cwd?: string;
    /** Picked here; none: the machine's default. */
    model?: ModelSummary;
    /** How hard it thinks from the start; none: the model's default. */
    effort?: EffortLevel;
    mode?: PermissionModeId;
    /** The machine's recent folders, as last asked. */
    projects?: ProjectInfo[];
    /**
     * The folder the user picked to work in as it is (a worktree from the list, one just made): the session gets no
     * worktree of its own there. Picking another folder clears it, as the desktop's Branch menu does.
     */
    direct?: string;
    /** What the machine said of `cwd` (projects.inspect): it offers a worktree of its own there, and the mode a session there starts in. */
    inspected?: { cwd: string; own: boolean; mode?: PermissionModeId };
}

export const draft = new Store<Draft>({});

/** The last machine started on, and the last folder on each, with the Cavvy it was on there (sessions/last-folder.ts). */
export const lastUsed = new Store<{ machineId?: string; cwd: Record<string, Remembered> }>(readJson("last-used", { cwd: {} }));
lastUsed.subscribe(() => writeJson("last-used", lastUsed.get()));

export function remember(machineId: string, cwd: string, server: string | undefined) {
    lastUsed.set((l) => ({ machineId, cwd: { ...l.cwd, [machineId]: { cwd, ...(server ? { server } : {}) } } }));
}

/** The folder last started in on the machine, as kept: checked against what it lists once it's asked (settleFolder). */
export const lastFolder = (machineId: string) => cwdOf(lastUsed.get().cwd[machineId]);

/** Another machine: its folders, model and mode are its own. */
export function pickMachine(machineId: string) {
    draft.set((d) => (d.machineId === machineId ? d : { machineId, cwd: lastFolder(machineId) }));
}
