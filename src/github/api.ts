// The real GitHubApi (src/github/types.ts): gh on this machine, as its signed-in user (docs/pull-requests.md).
// Tests pass fakes through GitHubApiDeps; the other pieces may pass a fake GitHubApi instead.

import { ghClient, ghError, isGhError, runGhAway, type GhClient, type GhRun } from "./gh";
import type { PrFilesInfo } from "./diff";
import type { OpenBranches } from "./prs";
import type { PrProbe } from "./watch";
import type { GhPrDetail, GhRate, GhTarget, GitHubApi } from "./types";

/** What githubApi() reaches the outside world with; tests swap in fakes. */
export interface GitHubApiDeps {
    /** Runs gh for the folder `cwd` (away from it: src/github/gh.ts). `stdin`: a request's JSON body. */
    gh?: (cwd: string, args: string[], signal?: AbortSignal, stdin?: string) => Promise<{ out: string; err: string; code: number }>;
    /** Where the server's own notes go (a branch not deleted after a merge, a watch that failed). */
    log?: (message: string) => void;
}

/** What the server's handlers use beyond GitHubApi. */
export interface GitHubServerApi extends GitHubApi {
    /** The light read the watch makes each minute. */
    probe(t: GhTarget, number: number): Promise<PrProbe>;
    /** When the last whole read of a pull request had it updated, and its head. */
    seen(t: GhTarget, number: number): { updatedAt: number; head: string } | undefined;
    /** The last rate limit read for any folder. */
    rate(): GhRate | undefined;
}

const FILES_KEPT_MS = 10 * 60_000;
/** How often a folder's refs of pull requests no longer open are looked for. */
const SWEEP_EVERY_MS = 10 * 60_000;
const DIFFS_KEPT = 6;

const valid = (repo: unknown): repo is string => typeof repo === "string" && /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) && !repo.split("/").some((p) => p === "." || p === "..");
const checkTarget = (t: GhTarget) => {
    if (!t || typeof t.cwd !== "string" || !valid(t.repo)) {
        throw ghError("invalid", "That isn't a repository.");
    }
};
const checkNumber = (n: unknown) => {
    if (!Number.isSafeInteger(n) || (n as number) < 1) {
        throw ghError("invalid", "That isn't a pull request or issue number.");
    }
};

/**
 * The rest of src/github, loaded on the first call: the agent's tools import this module with every session, in
 * every folder, GitHub or not (measured: 2 ms of loading saved there).
 */
type Core = typeof import("./context") & typeof import("./diff") & typeof import("./issues") & typeof import("./prs") & typeof import("./queries") & typeof import("./watch");
let loaded: Promise<Core> | undefined;
const core = (): Promise<Core> =>
    (loaded ??= Promise.all([import("./context"), import("./diff"), import("./issues"), import("./prs"), import("./queries"), import("./watch")]).then((all) => Object.assign({}, ...all) as Core));

/** The process's GitHubApi. */
export function githubApi(deps: GitHubApiDeps = {}): GitHubServerApi {
    const run: GhRun = deps.gh ?? runGhAway;
    let lastRate: GhRate | undefined;
    const client = (cwd: string): GhClient => ghClient(run, cwd, (r) => (lastRate = r));
    let kept: OpenBranches | undefined;
    const branches = async () => (kept ??= new (await core()).OpenBranches());
    const files = new Map<string, { at: number; info: PrFilesInfo }>();
    const diffs = new Map<string, { files: any[]; more: number }>();
    const diffCache = {
        get: (k: string) => diffs.get(k),
        set: (k: string, v: { files: any[]; more: number }) => {
            diffs.delete(k);
            diffs.set(k, v);
            while (diffs.size > DIFFS_KEPT) diffs.delete(diffs.keys().next().value!);
        },
    };
    const filesKey = (t: GhTarget, n: number) => `${t.cwd}\0${t.repo.toLowerCase()}#${n}`;
    /** Cavvy's refs for a pull request that's over go once it's seen so. */
    const settle = (t: GhTarget, d: GhPrDetail) => {
        if (d.state === "merged" || d.state === "closed") void core().then((m) => m.dropPrRefs(t.cwd, [d.number])).catch(() => undefined);
        return d;
    };
    const lastRead = new Map<string, { updatedAt: number; head: string }>();
    const read = async (t: GhTarget, n: number) => {
        const d = settle(t, await (await core()).readPr(client(t.cwd), t, n, await branches()));
        lastRead.delete(`${t.repo.toLowerCase()}#${n}`);
        lastRead.set(`${t.repo.toLowerCase()}#${n}`, { updatedAt: d.updatedAt, head: d.head.sha });
        if (lastRead.size > 100) lastRead.delete(lastRead.keys().next().value!);
        return d;
    };

    const swept = new Map<string, number>();
    /** At the page's opening: refs kept for pull requests that are no longer open, deleted. One request, only when there are any. */
    const sweep = async (cwd: string, repo: string) => {
        const numbers = (await (await core()).prRefNumbers(cwd)).slice(0, 50);
        if (!numbers.length) return;
        const [owner, name] = repo.split("/");
        const q = `query($owner: String!, $name: String!) { repository(owner: $owner, name: $name) { ${numbers.map((n) => `p${n}: pullRequest(number: ${n}) { state }`).join(" ")} } }`;
        const d = await client(cwd).graphql(q, { owner, name }, { tolerate: () => true });
        const over = numbers.filter((n) => {
            const s = d?.repository?.[`p${n}`]?.state;
            return s === "MERGED" || s === "CLOSED";
        });
        if (over.length) await (await core()).dropPrRefs(cwd, over);
    };

    const api: GitHubServerApi = {
        rate: () => lastRate,
        seen: (t, n) => lastRead.get(`${t.repo.toLowerCase()}#${n}`),
        async context(cwd, signal) {
            const ctx = await (await core()).readContext(client(cwd), cwd, signal);
            // When the page opens, not on every read (an agent's tools ask for the context too): once in a while per folder.
            const last = swept.get(cwd) ?? 0;
            if (Date.now() - last > SWEEP_EVERY_MS) {
                swept.set(cwd, Date.now());
                void sweep(cwd, ctx.repo).catch((e) => deps.log?.(`GitHub: couldn't tidy pull request refs: ${e instanceof Error ? e.message : e}`));
            }
            return ctx;
        },
        async prForBranch(cwd, signal) {
            const gh = client(cwd);
            const ctx = await (await core()).readContext(gh, cwd, signal);
            return (await core()).readPrForBranch(gh, cwd, ctx, signal);
        },
        async listPrs(t, query, o) {
            checkTarget(t);
            return (await core()).listPrs(client(t.cwd), t, typeof query === "string" ? query : "", o);
        },
        async pr(t, number) {
            checkTarget(t);
            checkNumber(number);
            return read(t, number);
        },
        async prCommits(t, number) {
            checkTarget(t);
            checkNumber(number);
            return (await core()).readPrCommits(client(t.cwd), t, number);
        },
        async prDiff(t, number, o) {
            checkTarget(t);
            checkNumber(number);
            const gh = client(t.cwd);
            const key = filesKey(t, number);
            let had = files.get(key);
            // The whole list reads the viewed states again; one file uses what that read.
            if (o.path === undefined || !had || Date.now() - had.at > FILES_KEPT_MS) {
                had = { at: Date.now(), info: await (await core()).prFilesInfo(gh, t, number) };
                files.set(key, had);
                if (files.size > 50) files.delete(files.keys().next().value!);
            }
            return (await core()).prDiff(gh, t, number, o, had.info, diffCache);
        },
        async prAction(t, number, action) {
            checkTarget(t);
            checkNumber(number);
            const done = await (await core()).prAct(client(t.cwd), t, number, action, { branches: await branches(), log: deps.log });
            const d = await read(t, number);
            return done?.branchKept ? { ...d, branchKept: true } : d;
        },
        async submitReview(t, number, review) {
            checkTarget(t);
            checkNumber(number);
            await (await core()).submitWholeReview(client(t.cwd), t, number, review);
            return read(t, number);
        },
        async setViewed(t, number, path, viewed) {
            checkTarget(t);
            checkNumber(number);
            const state = await (await core()).setViewed(client(t.cwd), t, number, path, viewed);
            files.get(filesKey(t, number))?.info.viewed.set(path, state);
            return state;
        },
        async checkLog(t, check, tail) {
            checkTarget(t);
            return (await core()).readCheckLog(client(t.cwd), t, check, tail);
        },
        async listIssues(t, query, o) {
            checkTarget(t);
            return (await core()).listIssues(client(t.cwd), t, typeof query === "string" ? query : "", o);
        },
        async issue(t, number) {
            checkTarget(t);
            checkNumber(number);
            return (await core()).readIssue(client(t.cwd), t, number);
        },
        async createIssue(t, input) {
            checkTarget(t);
            const gh = client(t.cwd);
            const n = await (await core()).createIssue(gh, t, input);
            return (await core()).readIssue(gh, t, n);
        },
        async issueAction(t, number, action) {
            checkTarget(t);
            checkNumber(number);
            const gh = client(t.cwd);
            await (await core()).issueAct(gh, t, number, action);
            return (await core()).readIssue(gh, t, number);
        },
        async issueTemplates(t) {
            checkTarget(t);
            return (await core()).issueTemplates(client(t.cwd), t);
        },
        async candidates(t, kind, query, number) {
            checkTarget(t);
            if (number !== undefined) checkNumber(number);
            return (await core()).candidates(client(t.cwd), t, kind === "reviewers" ? "reviewers" : "assignees", query, number);
        },
        async labels(t, query) {
            checkTarget(t);
            return (await core()).repoLabels(client(t.cwd), t, query);
        },
        async milestones(t) {
            checkTarget(t);
            return (await core()).repoMilestones(client(t.cwd), t);
        },
        async probe(t, number) {
            checkTarget(t);
            const [owner, name] = t.repo.split("/");
            const gh = client(t.cwd);
            const d = await gh.graphql((await core()).PR_PROBE, { owner, name, number }, { signal: t.signal, notFound: `#${number} isn't in ${t.repo}, or you can't see it.` });
            const pr = d?.repository?.pullRequest;
            if (!pr) throw ghError("not_found", `#${number} isn't in ${t.repo}, or you can't see it.`);
            return { signature: (await core()).probeSignature(pr), updatedAt: Date.parse(pr.updatedAt) || 0, head: String(pr.headRefOid ?? ""), ...(gh.rate() ? { rate: gh.rate() } : {}) };
        },
    };
    return api;
}

export { isGhError };
