// A new session being set up: where it runs (the machine, a folder on it) and
// what runs it (the model, the mode). The new-session screen and the sheets it
// opens (machine, folder, model, mode) share it. The machine and the folder
// last started with are kept for next time.

import type { EffortLevel, ModelSummary, PermissionModeId, ProjectInfo } from "@shared/protocol";
import { readJson, writeJson } from "./persist";
import { Store } from "./store";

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
}

export const draft = new Store<Draft>({});

/** The last machine started on, and the last folder on each. */
export const lastUsed = new Store<{ machineId?: string; cwd: Record<string, string> }>(readJson("last-used", { cwd: {} }));
lastUsed.subscribe(() => writeJson("last-used", lastUsed.get()));

export function remember(machineId: string, cwd: string) {
    lastUsed.set((l) => ({ machineId, cwd: { ...l.cwd, [machineId]: cwd } }));
}

/** Another machine: its folders, model and mode are its own. */
export function pickMachine(machineId: string) {
    draft.set((d) => (d.machineId === machineId ? d : { machineId, cwd: lastUsed.get().cwd[machineId] }));
}
