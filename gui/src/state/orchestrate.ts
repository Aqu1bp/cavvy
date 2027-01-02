// What every window holds of orchestrated work (docs/orchestrate.md); the rest is loaded when it's used (state/team.ts).

import { createSignal } from "solid-js";

/** Home's next prompt goes to a team. */
export const [teamOn, setTeamOn] = createSignal(false);

/** What's waiting for the user to let agents work without asking. */
export const [askAuto, setAskAuto] = createSignal<{ answer: (yes: boolean) => void }>();
