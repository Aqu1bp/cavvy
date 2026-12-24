// A diff is shown with its secrets redacted, and a change to one then looks like no change: what to say about it.

import { diffLines } from "./diff";
import { redact } from "./redact";

export const HIDDEN_CHANGE = "This changes a secret, hidden here";

/** Whether a line changes that looks the same, before and after, once its secrets are hidden. */
export function hidesChange(before: string, after: string): boolean {
    if (before === after || (redact(before) === before && redact(after) === after)) return false;
    // What the removed lines still hold once each added line that's the same as one of them is taken off.
    const gone: string[] = [];
    const added: string[] = [];
    for (const o of diffLines(before, after)) if (o.type !== "equal") (o.type === "del" ? gone : added).push(o.line);
    const left = new Map<string, number>();
    for (const l of gone) left.set(l, (left.get(l) ?? 0) + 1);
    const fresh = added.filter((l) => !left.get(l) || (left.set(l, left.get(l)! - 1), false));
    const looks = new Set([...left].filter(([, n]) => n > 0).map(([l]) => redact(l)));
    return fresh.some((l) => looks.has(redact(l)));
}
