// The modes approving a plan offers to go on in, as the machine says (PlanInteraction.modes, the one to offer first
// `primary`), in the desktop's words (gui/src/components/InteractionDock.tsx). A machine before those fields offers
// Accept edits first, then Manual and Auto (protocol.ts).

import type { PermissionModeId, PlanInteraction } from "@shared/protocol";
import { MODE_LABELS } from "@shared/protocol";

const BEFORE: PermissionModeId[] = ["acceptEdits", "default", "auto"];

/** The one to offer first, then the rest in the machine's order. */
export function planModes(ask: Pick<PlanInteraction, "modes" | "primary">): { primary: PermissionModeId; others: PermissionModeId[] } {
    const modes = ask.modes?.length ? ask.modes : BEFORE;
    const primary = ask.primary && modes.includes(ask.primary) ? ask.primary : modes[0]!;
    return { primary, others: modes.filter((m) => m !== primary) };
}

/** As the desktop's buttons say it, "auto-accept" cut to the mode's own name so it fits beside Keep planning. */
const LONG: Partial<Record<PermissionModeId, string>> = { acceptEdits: "Approve, accept edits", default: "Approve, ask for edits", auto: "Auto mode" };
/** Beside another button, where the card's question ("Approve the plan?") says what it's for. */
const SHORT: Partial<Record<PermissionModeId, string>> = { acceptEdits: "Accept edits", default: "Ask for edits", auto: "Auto mode" };

export const approveLabel = (m: PermissionModeId, short = false) => (short ? SHORT[m] : LONG[m]) ?? (short ? MODE_LABELS[m].label : `Approve, ${MODE_LABELS[m].label.toLowerCase()}`);
