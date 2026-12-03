// The merge box (docs/pull-requests.md, "Merging"): what it says first, and what it offers, for each state GitHub
// reports. Worked out here from the pull request as read, so the box only draws it, and each row of the spec's table
// is checked by test/gui-github-merge.test.ts.

import type { GhCheck, GhMergeBlocker, GhMergeMethod, GhPrDetail } from "@shared/protocol";
import { checkGroup, ordinal } from "./github-format";
import { plural } from "./format";

export type MergeOffer =
    /** Merge, with a menu of the methods the repository allows; `admin`: "Merge without waiting" is in the menu. */
    | { kind: "merge"; methods: GhMergeMethod[]; admin: boolean; queue: boolean }
    /** Only GitHub's administrator merge is left: the menu's "Merge without waiting", past what blocks it. */
    | { kind: "admin"; methods: GhMergeMethod[] }
    | { kind: "ready" }
    | { kind: "resolve" }
    | { kind: "github" }
    /** Update branch (a merge commit); `rebase`: "Update with rebase" in its menu. */
    | { kind: "update"; rebase: boolean }
    /** Merge when ready: auto-merge, or the merge queue. `stack`: "Merge stack when ready" in its menu. */
    | { kind: "auto"; methods: GhMergeMethod[]; queue: boolean; stack: boolean }
    | { kind: "autoOff" }
    | { kind: "dequeue" }
    /** The stack's next base is merged: onto the branch the stack merges into. */
    | { kind: "retarget"; to: string }
    /** The pull request under this one in its stack. */
    | { kind: "open"; number: number };

export interface MergeBox {
    /** The first line: whether it can merge. */
    headline: string;
    tone: "ok" | "wait" | "bad" | "muted" | "done";
    /** More to know, under it: who turned auto-merge on, a failed check that isn't required, the stack. */
    lines: string[];
    /** Required checks that fail or are still to report: named, each opening Checks. */
    checks: GhCheck[];
    offers: MergeOffer[];
}

const code = (s: string) => `\`${s}\``;

const HEADLINE: Record<Exclude<GhMergeBlocker, "conflicts" | "behind" | "changes_requested" | "review_required" | "checks_failing" | "checks_pending">, string> = {
    draft: "Draft",
    no_permission: "Only people with write access can merge.",
    checking: "Checking…",
    blocked: "Blocked by the repository's rules",
};

/** What a blocker says, for the pull request it's on. */
function blockerLine(b: GhMergeBlocker, pr: GhPrDetail, required: { failing: GhCheck[]; pending: GhCheck[] }): string {
    switch (b) {
        case "conflicts": return `Conflicts with ${code(pr.base.ref)}`;
        case "behind": return `Behind ${code(pr.base.ref)}`;
        case "changes_requested": {
            const who = pr.reviewers.filter((r) => r.state === "changes_requested").map((r) => r.actor.login);
            return who.length ? `Changes requested by ${who.length > 2 ? `${who[0]} and ${who.length - 1} others` : who.join(" and ")}` : "Changes requested";
        }
        case "review_required": {
            const n = pr.merge.reviewsNeeded;
            return n ? `Needs ${plural(n, "approving review")}` : "Needs an approving review";
        }
        case "checks_failing": return required.failing.length ? `${plural(required.failing.length, "required check")} failing` : "Required checks failing";
        case "checks_pending": return required.pending.length ? `Waiting on ${plural(required.pending.length, "check")}` : "Waiting on checks";
        default: return HEADLINE[b];
    }
}

export function mergeBox(pr: GhPrDetail, o: { archived?: boolean } = {}): MergeBox {
    const m = pr.merge;
    const v = pr.viewer;
    const lines: string[] = [];
    if (pr.state === "merged") return { headline: pr.mergedBy ? `Merged by ${pr.mergedBy}` : "Merged", tone: "done", lines, checks: [], offers: [] };
    if (pr.state === "closed") return { headline: "Closed", tone: "muted", lines, checks: [], offers: [] };

    const requiredChecks = pr.checks.items.filter((c) => c.required);
    const required = { failing: requiredChecks.filter((c) => checkGroup(c) === "failing"), pending: requiredChecks.filter((c) => checkGroup(c) === "pending") };
    const optionalFailed = pr.checks.items.filter((c) => !c.required && checkGroup(c) === "failing").length;
    const blockers = m.blockers;
    const first = blockers[0];
    const canMerge = !blockers.includes("no_permission");
    const may = canMerge && !o.archived;
    const auto = may && m.autoMergeAllowed && v.canEnableAutoMerge;
    const inStack = pr.stack?.entries.find((e) => e.number === pr.number);
    const below = inStack && pr.stack!.entries.find((e) => e.position === inStack.position - 1);
    const stackAuto = pr.stack?.source === "github" && pr.stack.entries.length > 1;
    const offers: MergeOffer[] = [];

    // The stack: what merging this one means, said whatever else the box says.
    const stackLines = () => {
        if (!below) return;
        if (below.state === "merged" && pr.base.ref === below.head) {
            lines.push(`Its base, ${code(below.head)}, is merged.`);
            if (v.canUpdate && !o.archived) offers.push({ kind: "retarget", to: pr.stack!.base });
        } else if (below.state === "open" || below.state === "draft") {
            lines.push(`This merges into #${below.number}'s branch, not ${code(pr.stack!.base)}.`);
            offers.push({ kind: "open", number: below.number });
        }
    };

    // In the queue, or set to merge by itself: that's the state, whatever still blocks it.
    if (m.queue && (m.queue.position !== undefined || m.queue.state)) {
        stackLines();
        if (may) offers.unshift({ kind: "dequeue" });
        return { headline: m.queue.position !== undefined ? `${ordinal(m.queue.position)} in the queue` : "In the merge queue", tone: "wait", lines, checks: [], offers };
    }
    if (m.autoMerge) {
        lines.push(`Turned on by ${m.autoMerge.by}`);
        for (const b of blockers) if (b !== "no_permission") lines.push(blockerLine(b, pr, required));
        stackLines();
        if (v.canDisableAutoMerge && !o.archived) offers.unshift({ kind: "autoOff" });
        return { headline: `Merges by itself when ready (${m.autoMerge.method})`, tone: "wait", lines, checks: [...required.failing, ...required.pending], offers };
    }

    const others = (skip: GhMergeBlocker) => blockers.filter((b) => b !== skip && b !== "no_permission").map((b) => blockerLine(b, pr, required));
    const admin = (): MergeOffer[] => (may && v.canMergeAsAdmin && m.methods.length ? [{ kind: "admin", methods: m.methods }] : []);
    // A base with a merge queue: Merge when ready joins it, whatever auto-merge allows (the queue takes no method).
    const autoOffer = (): MergeOffer[] => (may && m.queue ? [{ kind: "auto", methods: m.methods, queue: true, stack: false }] : auto && m.methods.length ? [{ kind: "auto", methods: m.methods, queue: false, stack: stackAuto }] : []);

    if (!first) {
        if (optionalFailed) lines.push(`${plural(optionalFailed, "check")} failed`);
        stackLines();
        if (may && m.methods.length) offers.unshift({ kind: "merge", methods: m.methods, admin: false, queue: Boolean(m.queue) });
        return { headline: "Ready to merge", tone: "ok", lines, checks: [], offers };
    }

    let tone: MergeBox["tone"] = "wait";
    let checks: GhCheck[] = [];
    switch (first) {
        case "no_permission":
            return { headline: HEADLINE.no_permission, tone: "muted", lines, checks: [], offers: [] };
        case "draft":
            tone = "muted";
            if (v.canUpdate && !o.archived) offers.push({ kind: "ready" });
            break;
        case "conflicts":
            tone = "bad";
            offers.push({ kind: "resolve" }, { kind: "github" });
            break;
        case "behind":
            if (v.canUpdateBranch && m.updateBranchAllowed && !o.archived) offers.push({ kind: "update", rebase: m.methods.includes("rebase") });
            offers.push(...admin());
            break;
        case "changes_requested":
            tone = "bad";
            offers.push(...autoOffer(), ...admin());
            break;
        case "review_required":
            offers.push(...autoOffer(), ...admin());
            break;
        case "checks_failing":
            tone = "bad";
            checks = required.failing;
            offers.push(...admin());
            break;
        case "checks_pending":
            checks = required.pending;
            offers.push(...autoOffer(), ...admin());
            break;
        case "checking":
            tone = "muted";
            break;
        case "blocked":
            // Blocked for nothing GitHub names, with required checks still to report (one expected that hasn't
            // started on this head): it's waiting on them.
            if (required.pending.length && blockers.length === 1) {
                checks = required.pending;
                offers.push(...autoOffer(), ...admin());
                return { headline: blockerLine("checks_pending", pr, required), tone, lines: (stackLines(), lines), checks, offers };
            }
            offers.push({ kind: "github" }, ...admin());
            break;
    }
    lines.push(...others(first));
    stackLines();
    return { headline: blockerLine(first, pr, required), tone, lines, checks, offers };
}

// ---------------------------------------------------------------------------
// The Merge dialog

const LAST = "cavvy.github.merge";
/** The method used last in this repository (this browser's memory of it). */
export function lastMethod(repo: string): GhMergeMethod | undefined {
    try {
        const all = JSON.parse(localStorage.getItem(LAST) ?? "{}") as Record<string, string>;
        const m = all[repo];
        return m === "merge" || m === "squash" || m === "rebase" ? m : undefined;
    } catch {
        return undefined;
    }
}
export function rememberMethod(repo: string, method: GhMergeMethod) {
    try {
        const all = JSON.parse(localStorage.getItem(LAST) ?? "{}") as Record<string, string>;
        localStorage.setItem(LAST, JSON.stringify({ ...all, [repo]: method }));
    } catch { /* private mode: GitHub's default next time */ }
}

/** The method the button does: the one used last here if it's still allowed, else GitHub's default for you, else the first allowed. */
export function pickMethod(methods: readonly GhMergeMethod[], last: GhMergeMethod | undefined, fallback: GhMergeMethod | undefined): GhMergeMethod | undefined {
    if (last && methods.includes(last)) return last;
    if (fallback && methods.includes(fallback)) return fallback;
    return methods[0];
}

export const METHOD: Record<GhMergeMethod, { menu: string; confirm: string }> = {
    merge: { menu: "Merge commit", confirm: "Merge" },
    squash: { menu: "Squash and merge", confirm: "Squash and merge" },
    rebase: { menu: "Rebase and merge", confirm: "Rebase and merge" },
};

/**
 * Delete branch in the Merge dialog: not for a fork's; fixed on when the repository deletes branches by itself.
 * Else for those who may push to the repository, but never its default branch. (GitHub says who may delete a
 * branch only once it's merged: viewerCanDeleteHeadRef is false while the pull request is open, whoever asks.)
 * A branch a rule protects is kept, and the merge says so.
 */
export function deleteBranchChoice(pr: GhPrDetail, o: { defaultBranch?: string } = {}): { shown: boolean; checked: boolean; fixed: boolean } {
    if (pr.head.fork || pr.head.deleted) return { shown: false, checked: false, fixed: false };
    if (pr.merge.deleteBranchOnMerge) return { shown: true, checked: true, fixed: true };
    const pushes = pr.viewer.permission === "admin" || pr.viewer.permission === "maintain" || pr.viewer.permission === "write";
    const may = pr.viewer.canDeleteHeadRef || (pushes && pr.head.ref !== o.defaultBranch);
    return { shown: may, checked: may, fixed: false };
}
