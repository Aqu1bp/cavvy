// Stacked pull requests worked out from branches (docs/pull-requests.md, "Stacked pull requests"), when GitHub
// doesn't know them as a stack: an open pull request whose base is another open pull request's head, in this
// repository, up to 10 deep.

import { prStateOf } from "./parse";
import type { GhStack } from "./types";

export const STACK_DEPTH = 10;

export interface OpenPr {
    number: number;
    title: string;
    state: string;
    isDraft?: boolean;
    headRefName: string;
    baseRefName: string;
    isCrossRepository?: boolean;
}

/**
 * The stack `number` is in, from the repository's pull requests (`prs`: the open ones, its own included, and
 * recently merged ones), or undefined when it's alone. Below it, the open one whose head is its base; at the
 * bottom, a merged one whose branch is still the base of the one above (its merge box offers to retarget);
 * above it, the open one based on its head (the oldest number when several are, so the stack is a line).
 */
export function branchStack(number: number, prs: OpenPr[]): GhStack | undefined {
    const own = prs.filter((p) => !p.isCrossRepository && Number.isSafeInteger(p.number));
    const open = own.filter((p) => String(p.state).toUpperCase() === "OPEN");
    const me = open.find((p) => p.number === number);
    if (!me) return undefined;
    const byHead = new Map<string, OpenPr>();
    for (const p of [...open].sort((a, b) => a.number - b.number)) if (!byHead.has(p.headRefName)) byHead.set(p.headRefName, p);
    const chain: OpenPr[] = [me];
    const seen = new Set([me.number]);
    for (let below = byHead.get(me.baseRefName); below && !seen.has(below.number) && chain.length < STACK_DEPTH; below = byHead.get(below.baseRefName)) {
        chain.unshift(below);
        seen.add(below.number);
    }
    // Merged with its branch kept: the bottom one's base is still its branch.
    const merged = own.filter((p) => String(p.state).toUpperCase() === "MERGED" && p.headRefName === chain[0]!.baseRefName && p.headRefName !== p.baseRefName).sort((a, b) => b.number - a.number)[0];
    if (merged && chain.length < STACK_DEPTH) chain.unshift(merged);
    for (let top = chain[chain.length - 1]!; chain.length < STACK_DEPTH; ) {
        const above = open.filter((p) => p.baseRefName === top.headRefName && !seen.has(p.number)).sort((a, b) => a.number - b.number)[0];
        if (!above) break;
        chain.push(above);
        seen.add(above.number);
        top = above;
    }
    if (chain.length < 2) return undefined;
    return {
        source: "branches",
        base: chain[0]!.baseRefName,
        entries: chain.map((p, i) => ({ number: p.number, title: p.title, state: prStateOf(p), head: p.headRefName, base: p.baseRefName, position: i + 1 })),
    };
}
