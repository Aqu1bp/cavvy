// A diff is shown with its secrets redacted, and a change to one then looks like no change: what to say about it.

import { diffLines } from "./diff";
import { redact } from "./redact";

export const HIDDEN_CHANGE = "This changes a secret, hidden here";

/** Whether a line changes that looks the same, before and after, once its secrets are hidden. */
export function hidesChange(before: string, after: string): boolean {
    if (before === after || (redact(before) === before && redact(after) === after)) return false;
    const ops = diffLines(before, after);
    const gone = new Set(ops.filter((o) => o.type === "del").map((o) => redact(o.line)));
    const same = new Set(ops.filter((o) => o.type === "del").map((o) => o.line));
    return ops.some((o) => o.type === "add" && !same.has(o.line) && gone.has(redact(o.line)));
}
