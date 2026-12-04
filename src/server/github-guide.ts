// The review guide's RPC (github.guide, github.writeGuide, github.cancelGuide; docs/pull-requests.md, "Review
// guide"): writes a guide with the project's model through the GuideHost the engine gives it, sends each stop to the
// windows as it comes, keeps the finished guide on disk, and says when a kept one is for an earlier head.

import { readFile, stat } from "fs/promises";
import { dirname, join } from "path";
import { agentCli } from "../backends/defs";
import type { GuideHost, GuideModel, GuideRpc, GuideVersion, MakeGuideRpc } from "../github/guide-contract";
import { DiffIndex, GUIDE_BUDGET, GUIDE_FILE_CAP, GUIDE_MAX_TOKENS, LINE_CAP, notWritten, GUIDE_SYSTEM, GuideLineReader, guidePrompt, parseGitattributes, selectInput, type GuideLine } from "../github/guide";
import { GuideStore } from "../github/guide-store";
import type { GhGuide, GhGuideState, GhGuideStop, GhPrFile, GhTarget } from "../github/types";

/** How long the model may take: a CLI starts a process of its own, so it gets a minute more. */
export const GUIDE_TIMEOUT_MS = 180_000;
export const GUIDE_CLI_TIMEOUT_MS = 240_000;
/** Guides of pull requests closed longer than this are removed when another is written. */
const CLOSED_DAYS = 30;
/** Pull requests asked about per write, to see whether their guides can go. */
const PRUNE_CHECKS = 3;

export const NO_MODEL_MESSAGE = "Choose a model in Settings to write guides.";
export const FAILED_MESSAGE = "Couldn't write the guide.";

interface Job {
    key: string;
    cwd: string;
    repo: string;
    number: number;
    head: string;
    /** The base it's written against: as asked, then as GitHub says once read. */
    baseRef?: string;
    mergeBase?: string;
    ctrl: AbortController;
    state: GhGuideState;
    why?: "cancelled" | "timeout" | "superseded";
}

type Version = { head: string; baseRef?: string; mergeBase?: string };

/**
 * Whether what was written for `had` (a guide, a job, a try) is for the version `want` asks about: the same head, and
 * the same merge base when both are known, else the same base branch when both are known.
 */
export function sameVersion(had: Version, want: Version): boolean {
    if (had.head !== want.head) return false;
    if (had.mergeBase && want.mergeBase) return had.mergeBase === want.mergeBase;
    return !had.baseRef || !want.baseRef || had.baseRef === want.baseRef;
}

/** Kept in memory: the latest of each, at most this many. */
const MEMORY = 200;

function remember<V>(map: Map<string, V>, key: string, value: V) {
    map.delete(key);
    map.set(key, value);
    if (map.size > MEMORY) map.delete(map.keys().next().value!);
}

/** The folder's repository root, where its `.gitattributes` is: the nearest folder up with a `.git`. */
async function repoRoot(cwd: string): Promise<string> {
    let dir = cwd;
    for (let i = 0; i < 40; i++) {
        if (await stat(join(dir, ".git")).then(() => true, () => false)) return dir;
        const up = dirname(dir);
        if (up === dir) break;
        dir = up;
    }
    return cwd;
}

class GuideWriter implements GuideRpc {
    private store: GuideStore;
    private jobs = new Map<string, Job>();
    /** How the last try for a head ended, when it didn't end in a guide (failed, stopped): until the next try. */
    private ended = new Map<string, Version & { state: GhGuideState }>();
    /** Files changed between two heads, by `<key>:<old>..<new>`. */
    private changed = new Map<string, string[]>();
    /** Pull requests seen open by the clean-up, and when. */
    private seenOpen = new Map<string, number>();
    private pruning = false;

    constructor(
        private host: GuideHost,
        private opts: GuideRpcOptions = {},
    ) {
        this.store = new GuideStore(host.dir);
    }

    async guide(p: { cwd: string; repo: string } & GuideVersion): Promise<GhGuideState> {
        const key = `${p.repo}#${p.number}`;
        const job = this.jobs.get(key);
        if (job && sameVersion(job, p)) return job.state;
        const [model, guides] = await Promise.all([this.model(p.cwd), this.store.list(p.repo, p.number)]);
        const named = model ? { model: model.ref, modelName: model.name } : {};
        const current = guides.find((g) => sameVersion({ head: g.head, baseRef: g.baseRef, mergeBase: g.base }, p));
        if (current) return { status: "ready", guide: current, ...named };
        // How the last try ended, unless it was for another model (one chosen since the last had none, say).
        const ended = this.ended.get(key);
        const endedHere = ended && sameVersion(ended, p) && ended.state.model === model?.ref;
        // The latest guide is for an earlier version: another head, or this head on another base (a retarget).
        const older = guides[0];
        const stale = older ? await this.staleGuide(p, older) : {};
        if (endedHere) return { ...ended.state, ...stale, ...named };
        if (older) return { status: "ready", ...stale, ...named };
        return { status: "none", ...named, ...(model ? {} : { error: { code: "no_model", message: NO_MODEL_MESSAGE } }) };
    }

    async write(p: { cwd: string; repo: string } & GuideVersion): Promise<GhGuideState> {
        const key = `${p.repo}#${p.number}`;
        const model = await this.model(p.cwd);
        // Checked after the wait for the model, so two windows asking at once share one guide.
        const running = this.jobs.get(key);
        if (running && sameVersion(running, p)) return running.state;
        if (running) {
            running.why = "superseded";
            running.ctrl.abort();
            this.jobs.delete(key);
        }
        this.ended.delete(key);
        if (!model) return this.fail({ key, cwd: p.cwd, repo: p.repo, number: p.number, head: p.head, baseRef: p.baseRef, mergeBase: p.mergeBase }, { status: "failed", error: { code: "no_model", message: NO_MODEL_MESSAGE } });
        const job: Job = {
            key,
            cwd: p.cwd,
            repo: p.repo,
            number: p.number,
            head: p.head,
            baseRef: p.baseRef,
            mergeBase: p.mergeBase,
            ctrl: new AbortController(),
            state: { status: "writing", startedAt: Date.now(), model: model.ref, modelName: model.name, partial: [] },
        };
        this.jobs.set(key, job);
        void this.run(job, model);
        return job.state;
    }

    async cancel(p: { repo: string; number: number }): Promise<null> {
        const job = this.jobs.get(`${p.repo}#${p.number}`);
        if (job) {
            job.why = "cancelled";
            job.ctrl.abort();
        }
        return null;
    }

    private async model(cwd: string): Promise<GuideModel | undefined> {
        return this.host.model(cwd).catch((e) => {
            this.host.log(`guide: couldn't pick a model: ${(e as Error)?.message ?? e}`);
            return undefined;
        });
    }

    /** `older` with what changed since it was written: its stops on those files marked. */
    private async staleGuide(p: { cwd: string; repo: string; number: number; head: string }, older: GhGuide): Promise<Pick<GhGuideState, "guide" | "stale">> {
        // The same head on another base: what the diff gained or lost isn't known without reading it, so no stop is marked.
        if (older.head === p.head) return { guide: older, stale: { files: [] } };
        const memo = `${p.repo}#${p.number}:${older.head}..${p.head}`;
        let files = this.changed.get(memo);
        if (!files) {
            try {
                const d = await this.host.api.prDiff({ cwd: p.cwd, repo: p.repo }, p.number, { head: p.head, range: { kind: "since", sha: older.head }, lines: 1 });
                files = d.files.flatMap((f) => (f.from ? [f.path, f.from] : [f.path]));
                remember(this.changed, memo, files);
            } catch (e) {
                // Which files changed is unknown (the earlier head may be gone): the guide shows as earlier, no stop marked.
                this.host.log(`guide ${p.repo}#${p.number}: couldn't compare ${older.head.slice(0, 7)} with ${p.head.slice(0, 7)}: ${(e as Error)?.message ?? e}`);
                return { guide: older, stale: { files: [] } };
            }
        }
        const set = new Set(files);
        const stops = older.stops.map((s) => (s.spots.some((sp) => set.has(sp.path)) ? { ...s, changedSince: true } : s));
        return { guide: { ...older, stops }, stale: { files } };
    }

    private emit(job: Pick<Job, "cwd" | "repo" | "number" | "head" | "baseRef" | "mergeBase">, state: GhGuideState) {
        this.host.emit({ cwd: job.cwd, repo: job.repo, number: job.number, head: job.head, ...(job.baseRef ? { baseRef: job.baseRef } : {}), ...(job.mergeBase ? { mergeBase: job.mergeBase } : {}), state });
    }

    private fail(job: Pick<Job, "key" | "cwd" | "repo" | "number" | "head" | "baseRef" | "mergeBase">, state: GhGuideState): GhGuideState {
        remember(this.ended, job.key, { head: job.head, baseRef: job.baseRef, mergeBase: job.mergeBase, state });
        this.emit(job, state);
        return state;
    }

    private async run(job: Job, model: GuideModel): Promise<void> {
        const started = Date.now();
        const t: GhTarget = { cwd: job.cwd, repo: job.repo, signal: job.ctrl.signal };
        const ms = this.opts.timeoutMs ?? (agentCli(model.ref.split(":")[0] ?? "") ? GUIDE_CLI_TIMEOUT_MS : GUIDE_TIMEOUT_MS);
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stops: GhGuideStop[] = [];
        let overview = "";
        let firstStop: number | undefined;
        let modelStarted = 0;
        try {
            // Stop and the time limit end it at once, even while GitHub is read or if the model is slow to notice.
            const aborted = new Promise<never>((_, reject) => job.ctrl.signal.addEventListener("abort", () => reject(new Error("aborted")), { once: true }));
            aborted.catch(() => {});
            const [pr, diff, commits, attrs] = await Promise.race([aborted, Promise.all([
                this.host.api.pr(t, job.number),
                this.host.api.prDiff(t, job.number, { head: job.head }),
                this.host.api.prCommits(t, job.number).catch(() => []),
                repoRoot(job.cwd).then((root) => readFile(join(root, ".gitattributes"), "utf8")).catch(() => ""),
            ])]);
            job.baseRef = pr.base.ref;
            job.mergeBase = diff.base;
            const rules = parseGitattributes(attrs);
            const files = await Promise.race([aborted, this.fillDeferred(t, job, diff.files, rules)]);
            const input = selectInput(files, rules);
            const skipped = (budget: boolean) => new Set(input.files.filter((e) => e.skip && (e.skip === "budget") === budget).map((e) => e.file.path));
            const index = new DiffIndex(files, skipped(false), skipped(true), new Set(input.partly));
            const prompt = guidePrompt(pr, commits, input);
            const take = (l: GuideLine) => {
                if (l.kind === "overview") {
                    overview ||= l.text;
                    return;
                }
                const stop = index.stop(l, `s${stops.length + 1}`);
                if (!stop) return;
                stops.push(stop);
                firstStop ??= Date.now();
                job.state = { ...job.state, partial: [...stops] };
                if (this.jobs.get(job.key) === job) this.emit(job, job.state);
            };
            const reader = new GuideLineReader();
            let streamed = false;
            timer = setTimeout(() => {
                job.why ??= "timeout";
                job.ctrl.abort();
            }, ms);
            job.ctrl.signal.throwIfAborted();
            modelStarted = Date.now();
            const res = await Promise.race([aborted, this.host.complete(job.cwd, {
                system: GUIDE_SYSTEM,
                prompt,
                maxTokens: GUIDE_MAX_TOKENS,
                signal: job.ctrl.signal,
                timeoutMs: ms,
                onText: (chunk) => {
                    streamed = true;
                    if (!job.ctrl.signal.aborted) reader.push(chunk).forEach(take);
                },
            })]);
            job.ctrl.signal.throwIfAborted();
            if (!streamed) reader.push(res.text).forEach(take);
            reader.end().forEach(take);
            const done = Date.now();
            this.host.log(
                `guide ${job.repo}#${job.number}: ${stops.length} stops, ${files.length} files (${input.unread} unread, ${input.partly.length} in part, ${input.chars} chars shown), ` +
                    `model ${res.model}, first stop ${firstStop ? `${((firstStop - modelStarted) / 1000).toFixed(1)}s` : "-"}${streamed ? "" : " (not streamed)"}, ` +
                    `model ${((done - modelStarted) / 1000).toFixed(1)}s, total ${((done - started) / 1000).toFixed(1)}s` +
                    `${res.tokens ? `, ${res.tokens.input} in / ${res.tokens.output} out` : ""}${res.cost !== undefined ? `, $${res.cost.toFixed(4)}` : ""}${reader.bad ? `, ${reader.bad} lines unread` : ""}`,
            );
            if (!stops.length) {
                this.jobs.delete(job.key);
                this.fail(job, { status: "failed", model: model.ref, modelName: model.name, error: { code: "empty", message: FAILED_MESSAGE } });
                return;
            }
            const guide: GhGuide = {
                repo: job.repo,
                number: job.number,
                head: diff.head || job.head,
                base: diff.base,
                baseRef: pr.base.ref,
                model: model.ref,
                modelName: model.name,
                createdAt: done,
                overview,
                stops,
                rest: index.rest(stops),
                ...(input.unread ? { unread: input.unread } : {}),
                ...(input.partly.length ? { partly: input.partly } : {}),
                ...(res.cost !== undefined ? { cost: res.cost } : {}),
                ...(res.tokens ? { tokens: res.tokens } : {}),
            };
            // A guide that couldn't be kept is still shown: it's written again next time.
            await this.store.save(guide).catch((e) => this.host.log(`guide ${job.repo}#${job.number}: couldn't keep it: ${(e as Error)?.message ?? e}`));
            if (this.jobs.get(job.key) !== job) return;
            this.jobs.delete(job.key);
            const state: GhGuideState = { status: "ready", guide, model: model.ref, modelName: model.name };
            this.emit(job, state);
            void this.prune(job);
        } catch (e) {
            if (this.jobs.get(job.key) !== job) return;
            this.jobs.delete(job.key);
            const err = e as { code?: string; message?: string };
            const code = job.why === "cancelled" ? "cancelled" : job.why === "timeout" ? "timeout" : err?.code === "no_model" ? "no_model" : "failed";
            if (code !== "cancelled") this.host.log(`guide ${job.repo}#${job.number}: ${code}: ${err?.message ?? e}`);
            const message = code === "no_model" ? NO_MODEL_MESSAGE : code === "cancelled" ? "Stopped." : FAILED_MESSAGE;
            this.fail(job, { status: "failed", model: model.ref, modelName: model.name, ...(stops.length ? { partial: stops } : {}), error: { code, message } });
        } finally {
            clearTimeout(timer);
        }
    }

    /**
     * The hunks of files the diff left out for its size (`deferred`), smallest first, as many as the model could be
     * shown: one request each.
     */
    private async fillDeferred(t: GhTarget, job: Job, files: GhPrFile[], rules: ReturnType<typeof parseGitattributes>): Promise<GhPrFile[]> {
        const written = files.filter((f) => !notWritten(f.path, rules));
        const want = written.filter((f) => f.deferred && !f.hunks.length).sort((a, b) => a.added + a.removed - (b.added + b.removed));
        if (!want.length) return files;
        // What the files already here will take of the budget, each at most its cap.
        let left = GUIDE_BUDGET - written.reduce((n, f) => n + Math.min(GUIDE_FILE_CAP, f.hunks.reduce((m, h) => m + h.lines.reduce((k, l) => k + Math.min(l.text.length, LINE_CAP) + 8, 0), 0)), 0);
        const got = new Map<string, GhPrFile>();
        for (const f of want) {
            // About 60 characters a changed line, with its context.
            if (left <= 0 || job.ctrl.signal.aborted) break;
            left -= Math.min((f.added + f.removed) * 60, GUIDE_FILE_CAP);
            const one = await this.host.api.prDiff(t, job.number, { head: job.head, path: f.path }).catch(() => undefined);
            const full = one?.files.find((o) => o.path === f.path);
            if (full?.hunks.length) got.set(f.path, full);
        }
        return files.map((f) => got.get(f.path) ?? f);
    }

    /** Removes guides of this repository's pull requests closed more than 30 days ago, asking GitHub about a few. */
    private async prune(job: Job): Promise<void> {
        if (this.pruning) return;
        this.pruning = true;
        try {
            const now = Date.now();
            const idle = (await this.store.idle(job.repo, job.number, CLOSED_DAYS, now)).filter((n) => now - (this.seenOpen.get(`${job.repo}#${n}`) ?? 0) > 86_400_000);
            for (const n of idle.slice(0, PRUNE_CHECKS)) {
                const pr = await this.host.api.pr({ cwd: job.cwd, repo: job.repo }, n).catch(() => undefined);
                if (!pr) continue;
                const ended = pr.mergedAt ?? pr.closedAt;
                if ((pr.state === "merged" || pr.state === "closed") && ended && now - ended > CLOSED_DAYS * 86_400_000) await this.store.remove(job.repo, n);
                else remember(this.seenOpen, `${job.repo}#${n}`, now);
            }
        } catch (e) {
            this.host.log(`guide: clean-up failed: ${(e as Error)?.message ?? e}`);
        } finally {
            this.pruning = false;
        }
    }
}

export interface GuideRpcOptions {
    /** The model's time limit, in place of GUIDE_TIMEOUT_MS or GUIDE_CLI_TIMEOUT_MS (tests). */
    timeoutMs?: number;
}

/** githubGuideRpc with options (tests). */
export function guideRpc(host: GuideHost, opts: GuideRpcOptions = {}): GuideRpc {
    return new GuideWriter(host, opts);
}

/** The review guide's three methods, for the engine to route github.guide, github.writeGuide and github.cancelGuide to. */
export const githubGuideRpc: MakeGuideRpc = (host) => new GuideWriter(host);
