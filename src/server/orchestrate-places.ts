// The machines a team's agents can run on, and how many each takes at once (docs/orchestrate.md).

import { availableParallelism, totalmem } from "os";
import { ORCHESTRATE_LIMITS } from "../agent/orchestrate";
import type { WorkPlace } from "./protocol";

/**
 * How many agents a machine takes at once. An agent mostly waits for its model; what it costs the machine is the
 * builds and tests it runs: two cores and 3 GB each, with one agent's worth left for the person on their own machine.
 */
export function roomFor(cores: number, memoryGb: number, own: boolean): number {
    const room = Math.floor(Math.min(cores / 2, memoryGb / 3)) - (own ? 1 : 0);
    return Math.max(1, Math.min(room, ORCHESTRATE_LIMITS.perMachine));
}

/** This machine. */
export function herePlace(): WorkPlace {
    const cores = availableParallelism();
    const memoryGb = Math.round(totalmem() / 1024 ** 3);
    return { name: "", cores, memoryGb, most: roomFor(cores, memoryGb, true) };
}
