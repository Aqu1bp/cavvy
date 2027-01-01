// What the window says of orchestrated work (docs/orchestrate.md): its line, its tasks in order, and a task's state in words.

import type { WorkTask, WorkView } from "@shared/protocol";
import { clock, plural } from "./format";

export const live = (t: WorkTask) => t.state === "working" || t.state === "checking" || t.state === "merging";
export const counted = (v: WorkView) => v.tasks.filter((t) => t.state !== "cancelled");
export const doneOf = (v: WorkView) => v.tasks.filter((t) => t.state === "done").length;

/** One line for the whole. `tone`: amber when it needs the user. */
export function teamLine(v: WorkView): { text: string; tone?: "amber" | "green" | "red"; busy?: boolean } {
    if (v.state === "done") return { text: "Done and checked", tone: "green" };
    if (v.state === "problems") return { text: "Finished with problems", tone: "amber" };
    if (v.state === "stopped") return { text: "Stopped" };
    if (v.state === "paused") return v.note ? { text: `Paused: ${v.note}`, tone: "amber" } : { text: "Paused" };
    const asks = v.tasks.filter((t) => t.asks);
    if (asks.length) return { text: asks.length === 1 ? `${asks[0]!.title} needs you` : `${asks.length} tasks need you`, tone: "amber" };
    if (v.until !== undefined) return { text: `Waiting for the usage limit, resets ${clock(v.until)}` };
    if (v.retryAt !== undefined) return { text: `Trying again at ${clock(v.retryAt)}` };
    if (v.checking) return { text: "Checking the whole against your request", busy: true };
    if (!v.tasks.length) return { text: "Planning", busy: true };
    const working = v.tasks.filter(live);
    if (!working.length) return { text: doneOf(v) === counted(v).length ? "Trying the whole" : "Planning what's next", busy: true };
    const waits = working.filter((t) => t.until !== undefined);
    if (waits.length === working.length) return { text: `Waiting for the usage limit, resets ${clock(Math.min(...waits.map((t) => t.until!)))}` };
    return { text: `${plural(working.length - waits.length, "agent")} working${waits.length ? `, ${waits.length} at a usage limit` : ""}`, busy: true };
}

/** What a task's row says under its title. */
export function taskLine(t: WorkTask, all: readonly WorkTask[]): { text: string; tone?: "amber" | "red" } {
    if (t.asks) return { text: t.note ?? "Needs your approval", tone: "amber" };
    if (t.held) return { text: "Stopped by you. Write to it to go on", tone: "amber" };
    if (t.movesAt !== undefined) return { text: `Can't be reached. Moves at ${clock(t.movesAt)}`, tone: "amber" };
    if (t.until !== undefined) return { text: `Usage limit, resets ${clock(t.until)}` };
    if (t.retryAt !== undefined) return { text: `Error, tries again at ${clock(t.retryAt)}` };
    switch (t.state) {
        case "checking":
            return { text: t.activity ? `Checking: ${t.activity}` : "Being checked" };
        case "merging":
            return { text: "Merging" };
        case "working":
            return { text: t.activity ?? (t.rounds ? "Fixing what the check found" : "Starting") };
        case "failed":
            return { text: t.note ?? "Failed", tone: "red" };
        case "waiting": {
            const on = (t.needs ?? []).map((id) => all.find((x) => x.id === id)).filter((x): x is WorkTask => Boolean(x && x.state !== "done" && x.state !== "cancelled"));
            return { text: !on.length ? "Next free agent" : on.length === 1 ? `After ${on[0]!.title}` : `After ${on.length} tasks` };
        }
        default:
            return { text: "" };
    }
}
