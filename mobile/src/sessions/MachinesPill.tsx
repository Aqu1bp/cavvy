// How a machine stands, as the app shows it everywhere: a dot's colour (green
// connected, amber on its way, red needs you, grey off) and the phase it's in.

import { useSyncExternalStore } from "react";
import type { Machine, Phase } from "../state/machine";
import type { Palette } from "../ui/theme";

export const phaseColor = (p: Palette, phase: Phase) => (phase === "open" ? p.ok : phase === "needs-you" ? p.danger : phase === "off" ? p.fg4 : p.warn);

export function usePhase(m: Machine): Phase {
    return useSyncExternalStore(m.status.subscribe, () => m.status.get().phase);
}
