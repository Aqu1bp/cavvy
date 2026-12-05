// The github.* methods (src/server/protocol.ts; docs/pull-requests.md): each checks what it's given, calls the
// GitHubApi on this machine (the window routes a call for a server's folder to that server's Cavvy itself), and
// turns a GhError into an RpcError whose code is the GhErrorCode. The engine hands every github.* request here.

import { loadSettings, worktreeSettings } from "../config/settings";
import { isTrusted } from "../config/trust";
import type { GitHubServerApi } from "../github/api";
import type { GhAuth } from "../github/auth";
import { isGhError } from "../github/gh";
import type { GuideRpc } from "../github/guide-contract";
import { deleteView, listViews, saveView, viewsFile } from "../github/views";
import type { PrWatches } from "../github/watch";
import type { GhDiffRange, GhIssueWorktree, GhNewIssue, GhSavedView, GhTarget } from "../github/types";
import { slugify } from "./plans";
import type { Method } from "./protocol";
import { RpcError } from "./rpc-error";
import { createWorktree, createWorktreeWithHooks, listWorktrees, type Log } from "./worktrees";
import { runGit } from "./git-publish";

export interface GithubRpcHost {
    api: GitHubServerApi;
    watches: PrWatches;
    auth: GhAuth;
    guide: GuideRpc;
    /** The window is still connected: a watch for one that went is never started. */
    connected(client: unknown): boolean;
    /** The folder a call names, checked to be one (the engine's gitFolder). */
    folder(v: unknown): string;
    /** A Git step in the folder as the engine runs one (trusted, one at a time). */
    gitAction<T>(cwd: unknown, work: (cwd: string) => Promise<T>): Promise<T>;
    /** A window asked about this pull request's guide: guide events go to it. */
    askedGuide(client: unknown, repo: string, number: number): void;
    /** A sign-in from the page finished: `github.auth` to the windows. */
    signedIn(cwd: string, r: { signedIn: boolean; login?: string }): void;
    /** Where saved views are kept (tests point it elsewhere). */
    viewsFile?: string;
    log?: Log;
}

/** A GhError as the window gets it; anything else as it was. */
export function rpcErrorOf(e: unknown, folder?: string): unknown {
    if (e instanceof RpcError) return e;
    if (!isGhError(e)) return e;
    return new RpcError(e.message, e.code, e.code === "needs_trust" ? folder : undefined, { ...(e.retryAt ? { retryAt: e.retryAt } : {}), ...(e.url ? { url: e.url } : {}) });
}

const bad = (message: string) => new RpcError(message, "invalid");
const str = (v: unknown, name: string, max = 4096): string => {
    if (typeof v !== "string" || !v || v.length > max) throw bad(`${name} is missing or too long.`);
    return v;
};
const optStr = (v: unknown, name: string, max = 4096): string | undefined => (v === undefined || v === null ? undefined : str(v, name, max));
const int = (v: unknown, name: string): number => {
    if (!Number.isSafeInteger(v) || (v as number) < 1) throw bad(`${name} isn't a number.`);
    return v as number;
};
const optInt = (v: unknown, name: string, min = 1): number | undefined => {
    if (v === undefined || v === null) return undefined;
    if (!Number.isSafeInteger(v) || (v as number) < min) throw bad(`${name} isn't a number.`);
    return v as number;
};
const obj = (v: unknown, name: string): any => {
    if (!v || typeof v !== "object" || Array.isArray(v)) throw bad(`${name} is missing.`);
    return v;
};
const repoOf = (v: unknown): string => {
    if (typeof v !== "string" || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v) || v.split("/").some((p) => p === "." || p === "..")) throw bad("That isn't a repository.");
    return v;
};
function rangeOf(v: unknown): GhDiffRange | undefined {
    if (v === undefined || v === null) return undefined;
    const r = obj(v, "range");
    if (r.kind === "all") return { kind: "all" };
    if ((r.kind === "since" || r.kind === "commit") && typeof r.sha === "string" && /^[0-9a-f]{40,64}$/.test(r.sha)) return { kind: r.kind, sha: r.sha };
    throw bad("That isn't a range of the pull request.");
}

/** Which base a guide is for, as the window knows it (guide-contract.ts GuideVersion). */
const guideBase = (p: Record<string, any>) => ({ ...(optStr(p.baseRef, "baseRef", 255) ? { baseRef: p.baseRef as string } : {}), ...(optStr(p.mergeBase, "mergeBase", 64) ? { mergeBase: p.mergeBase as string } : {}) });

/** Handles one github.* request. */
export async function githubRpc(host: GithubRpcHost, client: unknown, method: Method, p: Record<string, any>): Promise<unknown> {
    let folder: string | undefined;
    const target = (): GhTarget => {
        folder = host.folder(p.cwd);
        return { cwd: folder, repo: repoOf(p.repo) };
    };
    try {
        switch (method) {
            case "github.context":
                folder = host.folder(p.cwd);
                return await host.api.context(folder);
            case "github.signIn": {
                folder = host.folder(p.cwd);
                const cwd = folder;
                return await host.auth.start((r) => host.signedIn(cwd, r));
            }
            case "github.views":
                return listViews(host.viewsFile ?? viewsFile());
            case "github.saveView":
                return saveView(obj(p.view, "view") as GhSavedView, host.viewsFile ?? viewsFile());
            case "github.deleteView":
                return deleteView(str(p.id, "id", 64), host.viewsFile ?? viewsFile());
            case "github.prs":
                return await host.api.listPrs(target(), typeof p.query === "string" ? p.query.slice(0, 1000) : "", { after: optStr(p.after, "after", 200), limit: optInt(p.limit, "limit", 0) });
            case "github.issues":
                return await host.api.listIssues(target(), typeof p.query === "string" ? p.query.slice(0, 1000) : "", { after: optStr(p.after, "after", 200), limit: optInt(p.limit, "limit", 0) });
            case "github.pr":
                return await host.api.pr(target(), int(p.number, "number"));
            case "github.prCommits":
                return await host.api.prCommits(target(), int(p.number, "number"));
            case "github.prDiff":
                return await host.api.prDiff(target(), int(p.number, "number"), {
                    head: str(p.head, "head", 64),
                    range: rangeOf(p.range),
                    path: optStr(p.path, "path"),
                    full: p.full === true || undefined,
                    lines: optInt(p.lines, "lines", 0),
                    ignoreWhitespace: p.ignoreWhitespace === true || undefined,
                    whole: p.whole === true || undefined,
                });
            case "github.prWatch": {
                const t = target();
                const number = int(p.number, "number");
                if (p.on === true && !host.connected(client)) return null;
                host.watches.set(client, t, number, p.on === true);
                return null;
            }
            case "github.prAction":
                return await host.api.prAction(target(), int(p.number, "number"), obj(p.action, "action"));
            case "github.prViewed": {
                const path = str(p.path, "path");
                return { path, viewed: await host.api.setViewed(target(), int(p.number, "number"), path, p.viewed === true) };
            }
            case "github.checkLog":
                return await host.api.checkLog(target(), str(p.check, "check", 300), optInt(p.tail, "tail"));
            case "github.candidates":
                return await host.api.candidates(target(), p.kind === "reviewers" ? "reviewers" : "assignees", typeof p.query === "string" ? p.query : "", optInt(p.number, "number"));
            case "github.labels":
                return await host.api.labels(target(), typeof p.query === "string" ? p.query : undefined);
            case "github.milestones":
                return await host.api.milestones(target());
            case "github.guide": {
                const t = target();
                const number = int(p.number, "number");
                host.askedGuide(client, t.repo, number);
                return await host.guide.guide({ cwd: t.cwd, repo: t.repo, number, head: str(p.head, "head", 64), ...guideBase(p), ...(typeof p.sessionId === "string" ? { sessionId: p.sessionId } : {}) });
            }
            case "github.writeGuide": {
                const t = target();
                const number = int(p.number, "number");
                host.askedGuide(client, t.repo, number);
                return await host.guide.write({ cwd: t.cwd, repo: t.repo, number, head: str(p.head, "head", 64), ...guideBase(p), ...(typeof p.sessionId === "string" ? { sessionId: p.sessionId } : {}) });
            }
            case "github.cancelGuide": {
                const t = target();
                return await host.guide.cancel({ cwd: t.cwd, repo: t.repo, number: int(p.number, "number") });
            }
            case "github.issue":
                return await host.api.issue(target(), int(p.number, "number"));
            case "github.createIssue": {
                const input: GhNewIssue = {
                    title: str(p.title, "title", 256),
                    ...(typeof p.body === "string" ? { body: p.body } : {}),
                    ...(Array.isArray(p.labels) ? { labels: p.labels } : {}),
                    ...(Array.isArray(p.assignees) ? { assignees: p.assignees } : {}),
                    ...(p.milestone !== undefined ? { milestone: int(p.milestone, "milestone") } : {}),
                };
                return await host.api.createIssue(target(), input);
            }
            case "github.issueAction":
                return await host.api.issueAction(target(), int(p.number, "number"), obj(p.action, "action"));
            case "github.issueTemplates":
                return await host.api.issueTemplates(target());
            case "github.issueWorktree":
                return await issueWorktree(host, target(), int(p.number, "number"));
            default:
                throw new RpcError(`Unknown method ${method}`, "unknown_method");
        }
    } catch (e) {
        throw rpcErrorOf(e, folder);
    }
}

/** A few words of a title, for a branch name. */
export function issueBranch(prefix: string, number: number, title: string): string {
    const words = slugify(title, 40).split("-").filter(Boolean).slice(0, 5).join("-");
    return `${prefix}${number}${words ? `-${words}` : ""}`;
}

/**
 * An issue's worktree (github.issueWorktree): on a new branch `<prefix><number>-<words>`, from where a new worktree
 * starts (worktree.baseRef); one already on that branch is used as it is.
 */
async function issueWorktree(host: GithubRpcHost, t: GhTarget, number: number): Promise<GhIssueWorktree> {
    const issue = await host.api.issue(t, number);
    const ref = { number: issue.number, title: issue.title, url: issue.url };
    return host.gitAction(t.cwd, async (cwd) => {
        const settings = worktreeSettings(loadSettings(cwd, { trusted: isTrusted(cwd) }));
        const branch = issueBranch(settings.branchPrefix, number, issue.title);
        let worktrees: ReturnType<typeof listWorktrees> = [];
        try {
            worktrees = listWorktrees(cwd);
        } catch {
            // none listed: one is made
        }
        const there = worktrees.find((w) => w.branch === branch && w.exists);
        if (there) return { path: there.path, branch, reused: true, issue: ref };
        const exists = (await runGit(cwd, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], false)).code === 0;
        if (exists) {
            const made = await createWorktree({ path: cwd, branch }, host.log, { existingBranch: true });
            return { path: made.path, branch: made.branch, reused: true, issue: ref };
        }
        let base: string | undefined;
        if (settings.baseRef === "fresh") {
            const r = await runGit(cwd, ["rev-parse", "--verify", "--quiet", "refs/remotes/origin/HEAD^{commit}"], false);
            if (!r.code && /^[0-9a-f]{40,64}$/.test(r.out.trim())) base = r.out.trim();
        }
        const made = await createWorktreeWithHooks({ path: cwd, branch, ...(base ? { base } : {}) }, host.log);
        return { path: made.path, branch: made.branch, issue: ref };
    });
}
