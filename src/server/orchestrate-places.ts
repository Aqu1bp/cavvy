// The machines a team's agents can run on, and how many each takes at once (docs/orchestrate.md).

import { availableParallelism, loadavg, totalmem } from "os";
import type { WorkPlace } from "./protocol";

/**
 * How many agents a machine takes at once. An agent mostly waits for its model; what it costs the machine is the
 * builds and tests it runs: two cores and 3 GB each, with one agent's worth left for the person on their own machine.
 * Nothing else bounds it: more machines, or larger ones, take more.
 */
export function roomFor(cores: number, memoryGb: number, own: boolean): number {
    return Math.max(1, Math.floor(Math.min(cores / 2, memoryGb / 3)) - (own ? 1 : 0));
}

/** This machine. */
export function herePlace(): WorkPlace {
    const cores = availableParallelism();
    const memoryGb = Math.round(totalmem() / 1024 ** 3);
    return { name: "", cores, memoryGb, most: roomFor(cores, memoryGb, true) };
}

/** A machine as it is now. */
export interface PlaceNow {
    cores: number;
    memoryGb: number;
    most: number;
    /** How busy its processor is, 0 to 1. */
    load: number;
    os: string;
    /** Agents at work on it, whoever's. */
    agents: number;
    git: boolean;
}

export const hereNow = (): PlaceNow => {
    const h = herePlace();
    return { cores: h.cores, memoryGb: h.memoryGb, most: h.most, load: Math.min(1, loadavg()[0]! / h.cores), os: process.platform === "darwin" ? "macOS" : "Linux", agents: 0, git: true };
};

/** One that could take another agent. */
export interface Candidate {
    /** "": this machine. */
    name: string;
    most: number;
    busy: number;
    load: number;
}

/**
 * Where the next agent goes: where the largest share of the room is free, so each machine takes as much as it's good
 * for, and this one where they're even, as nothing has to be sent. One whose processor is full already (the agents'
 * own work, or something else's) waits, unless it has none of them yet.
 */
export function pickPlace(list: readonly Candidate[]): string | undefined {
    const free = (c: Candidate) => (c.most - c.busy) / c.most;
    return list.filter((c) => c.busy < c.most && (c.load < 0.95 || !c.busy)).sort((a, b) => free(b) - free(a) || Number(a.name !== "") - Number(b.name !== "") || a.name.localeCompare(b.name))[0]?.name;
}
