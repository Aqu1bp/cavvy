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
 * The stack `number` is in, from the repository's open pull requests (`open`, its own included), or undefined
 * when it's alone. Below it, the one whose head is its base; above it, the one based on its head (the oldest
 * number when several are, so the stack is a line).
 */
export function branchStack(number: number, open: OpenPr[]): GhStack | undefined {
    const own = open.filter((p) => !p.isCrossRepository && Number.isSafeInteger(p.number));
    const me = own.find((p) => p.number === number);
    if (!me) return undefined;
    const byHead = new Map<string, OpenPr>();
    for (const p of [...own].sort((a, b) => a.number - b.number)) if (!byHead.has(p.headRefName)) byHead.set(p.headRefName, p);
    const chain: OpenPr[] = [me];
    const seen = new Set([me.number]);
    for (let below = byHead.get(me.baseRefName); below && !seen.has(below.number) && chain.length < STACK_DEPTH; below = byHead.get(below.baseRefName)) {
        chain.unshift(below);
        seen.add(below.number);
    }
    for (let top = chain[chain.length - 1]!; chain.length < STACK_DEPTH; ) {
        const above = own.filter((p) => p.baseRefName === top.headRefName && !seen.has(p.number)).sort((a, b) => a.number - b.number)[0];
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
