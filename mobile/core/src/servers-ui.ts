// Stands in for gui/src/components/Servers.tsx when the core is bundled: what the window's state asks of it. The
// phone's machines are always its "servers", and what one needs from the user is said on its row (views/machines.ts).

import { watchOthers } from "../../../gui/src/components/OtherMachines";
import { activate } from "../../../gui/src/state/navigation";
import { reportError } from "../../../gui/src/state/toasts";
export { HERE, refreshServerList, serverList, serverTouched, setServerSync } from "../../../gui/src/state/servers";

export const connected = () => watchOthers("This phone");
export const setMachineIssue = () => {};
export const machineCredentials = () => Promise.resolve(undefined);
/** A window goes to a machine: the phone shows its session instead. */
export async function switchMachine(name: string | undefined, sessionId?: string) {
    if (sessionId) await activate(sessionId);
    else reportError(new Error(`Can't reach ${name ?? "that machine"}.`));
}
