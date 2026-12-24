// A diff is shown with its secrets redacted, and a change to one then looks like no change: what to say about it.

import { diffLines } from "./diff";
import { redact } from "./redact";

export const HIDDEN_CHANGE = "This changes a secret, hidden here";

/** Whether lines that change between the two texts look unchanged once their secrets are hidden. */
export function hidesChange(before: string, after: string): boolean {
    const [b, a] = [redact(before), redact(after)];
    if (before === after || (b === before && a === after)) return false;
    const changed = (x: string, y: string) => diffLines(x, y).filter((o) => o.type !== "equal").length;
    return changed(b, a) < changed(before, after);
}
