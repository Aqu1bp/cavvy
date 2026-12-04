// Where Continue from your terminal looks: a machine, and a folder on it. Shared by its screen and the sheets that
// pick them; it starts where the last new session did.

import type { ProjectInfo } from "@shared/protocol";
import { machines } from "../state/app";
import { lastFolder, lastUsed } from "../state/draft";
import { Store } from "../state/store";

export interface CliPick {
    machineId?: string;
    cwd?: string;
    /** The machine's recent folders, once it's said. */
    projects?: ProjectInfo[];
}

export const cliPick = new Store<CliPick>({});

/** The machine of the last new session (or the first connected), and its folder there, unless one's picked already. */
export function startPick() {
    const now = cliPick.get();
    if (now.machineId && machines.get().some((e) => e.machine.id === now.machineId)) return;
    const ms = machines.get();
    const last = lastUsed.get();
    const id = (ms.find((e) => e.machine.id === last.machineId) ?? ms.find((e) => e.machine.open) ?? ms[0])?.machine.id;
    cliPick.set({ machineId: id, cwd: id ? lastFolder(id) : undefined });
}

export function pickCliMachine(id: string) {
    if (cliPick.get().machineId === id) return;
    cliPick.set({ machineId: id, cwd: lastFolder(id) });
}
