// Keeping a pull request on screen up to date (github.prWatch; docs/pull-requests.md, "When the pull request
// changes while you look"): while a window shows it, a light read each minute (when it was last updated, its
// head, its state and checks, its counts), and the whole pull request read again only when that changed, sent to
// every window showing it. Several windows on one pull request share one poll; it stops when the last one stops
// showing it, and waits for the hour to refill when fewer than 100 points are left. Nothing runs while nothing's
// on screen.

import type { GhErrorCode, GhPrDetail, GhRate, GhTarget } from "./types";
import { isGhError } from "./gh";

export const prWatchTiming = {
    everyMs: 60_000,
    maxBackoffMs: 15 * 60_000,
    /** Below this many points left, wait for the reset rather than spend the user's last ones. */
    lowBudget: 100,
};

export interface PrProbe {
    /** What changes when anything worth reading again does. */
    signature: string;
    /** When GitHub last updated it, and its head: the first light read is checked against the window's whole read. */
    updatedAt?: number;
    head?: string;
    rate?: GhRate;
}

export interface PrWatchDeps {
    probe(t: GhTarget, number: number): Promise<PrProbe>;
    read(t: GhTarget, number: number): Promise<GhPrDetail>;
    /** The last whole read of it (the window's, just before it asked to watch), if any. */
    seen?(t: GhTarget, number: number): { updatedAt: number; head: string } | undefined;
    /** The pull request as it is now, to the windows showing it (each with the folder it asked from). */
    emit(to: unknown, e: { cwd: string; repo: string; number: number; detail: GhPrDetail }): void;
    /** A light or whole read failed (the first of a run of failures, or another kind than the last): the window says so. */
    failed?(to: unknown, e: { cwd: string; repo: string; number: number; error: { code: GhErrorCode; message: string; retryAt?: number } }): void;
    log?(message: string): void;
    now?: () => number;
}

interface Watch {
    repo: string;
    number: number;
    /** Each window showing it, with the folder it asked from. */
    windows: Map<unknown, string>;
    last?: string;
    timer?: ReturnType<typeof setTimeout>;
    failures: number;
    /** The code of the failure the windows were last told of; cleared once a read works again. */
    failedWith?: string;
    /** What they were told: a window joining meanwhile is told too. */
    failure?: { code: GhErrorCode; message: string; retryAt?: number };
    stop: AbortController;
}

export class PrWatches {
    private watches = new Map<string, Watch>();
    constructor(private readonly d: PrWatchDeps) {}

    private key(repo: string, number: number) {
        return `${repo.toLowerCase()}#${number}`;
    }

    /** A window shows pull request `number` (`on`), or doesn't any more. */
    set(window: unknown, t: { cwd: string; repo: string }, number: number, on: boolean) {
        const key = this.key(t.repo, number);
        let w = this.watches.get(key);
        if (!on) {
            if (!w) return;
            w.windows.delete(window);
            if (!w.windows.size) this.end(key);
            return;
        }
        if (!w) {
            w = { repo: t.repo, number, windows: new Map(), failures: 0, stop: new AbortController() };
            this.watches.set(key, w);
            w.windows.set(window, t.cwd);
            // The first light read is the baseline: the window has just read the whole pull request.
            void this.tick(key, true);
            return;
        }
        const joining = !w.windows.has(window);
        w.windows.set(window, t.cwd);
        if (joining && w.failure) this.d.failed?.(window, { cwd: t.cwd, repo: w.repo, number, error: w.failure });
    }

    /** A window went away: everything it watched stops for it. */
    drop(window: unknown) {
        for (const [key, w] of [...this.watches]) {
            if (!w.windows.delete(window)) continue;
            if (!w.windows.size) this.end(key);
        }
    }

    /** What's being watched, for tests. */
    get size() {
        return this.watches.size;
    }

    stopAll() {
        for (const key of [...this.watches.keys()]) this.end(key);
    }

    private end(key: string) {
        const w = this.watches.get(key);
        if (!w) return;
        clearTimeout(w.timer);
        w.stop.abort();
        this.watches.delete(key);
    }

    private schedule(key: string, w: Watch, ms: number) {
        clearTimeout(w.timer);
        w.timer = setTimeout(() => void this.tick(key, false), ms);
    }

    private async tick(key: string, first: boolean) {
        const w = this.watches.get(key);
        if (!w) return;
        const cwd = [...w.windows.values()][0]!;
        const t: GhTarget = { cwd, repo: w.repo, signal: w.stop.signal };
        try {
            const p = await this.d.probe(t, w.number);
            if (this.watches.get(key) !== w) return;
            w.failures = 0;
            // At first, a change between the window's whole read and this one is news too.
            const seen = first ? this.d.seen?.(t, w.number) : undefined;
            const changed = first ? !seen || (p.updatedAt ?? 0) > seen.updatedAt || (p.head !== undefined && p.head !== seen.head) : p.signature !== w.last;
            // After a failure the windows were told of, the whole pull request again: it says reading works again.
            if (changed || w.failedWith) {
                const detail = await this.d.read(t, w.number);
                if (this.watches.get(key) !== w) return;
                w.failedWith = undefined;
                w.failure = undefined;
                for (const [window, at] of w.windows) this.d.emit(window, { cwd: at, repo: w.repo, number: w.number, detail });
            }
            w.last = p.signature;
            const now = this.d.now?.() ?? Date.now();
            const low = p.rate && p.rate.remaining < prWatchTiming.lowBudget;
            this.schedule(key, w, low ? Math.max(prWatchTiming.everyMs, (p.rate!.resetAt ?? now + prWatchTiming.maxBackoffMs) - now + 1000) : prWatchTiming.everyMs);
        } catch (e) {
            if (this.watches.get(key) !== w || w.stop.signal.aborted) return;
            const code = isGhError(e) ? e.code : "gh";
            const error = { code, message: isGhError(e) ? e.message : "GitHub couldn't be read.", ...(isGhError(e) && e.retryAt ? { retryAt: e.retryAt } : {}) };
            // Kept as it is now, for a window that joins; those showing it hear only of another kind.
            w.failure = error;
            if (w.failedWith !== code) {
                w.failedWith = code;
                for (const [window, at] of w.windows) this.d.failed?.(window, { cwd: at, repo: w.repo, number: w.number, error });
            }
            // Gone, or no longer visible: nothing more to read.
            if (isGhError(e) && (e.code === "not_found" || e.code === "sign_in" || e.code === "gh_missing")) {
                this.end(key);
                return;
            }
            const now = this.d.now?.() ?? Date.now();
            if (isGhError(e) && e.code === "rate_limited" && e.retryAt) {
                this.schedule(key, w, Math.max(prWatchTiming.everyMs, e.retryAt - now + 1000));
                return;
            }
            w.failures++;
            this.d.log?.(`Watching ${w.repo}#${w.number}: ${e instanceof Error ? e.message : e}`);
            this.schedule(key, w, Math.min(prWatchTiming.maxBackoffMs, prWatchTiming.everyMs * 2 ** w.failures));
        }
    }
}

/** The light read's answer (queries.ts PR_PROBE) as a signature. */
export function probeSignature(pr: any): string {
    if (!pr) return "";
    return JSON.stringify([
        pr.updatedAt,
        pr.headRefOid,
        pr.state,
        pr.mergeStateStatus,
        pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.state ?? null,
        // Each check's move (one of three finishing), while the whole stays pending.
        pr.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts ?? null,
        pr.comments?.totalCount,
        pr.reviewThreads?.totalCount,
        pr.reviews?.totalCount,
    ]);
}
