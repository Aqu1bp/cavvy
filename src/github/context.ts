// The folder's GitHub repositories (github.context): its remotes read with Git, locally, then one GraphQL request
// for each one's facts, the signed-in login and the permission. Reading remotes runs no program of the folder's,
// so it needs no trust.

import { githubRepo, runGit } from "../server/git-publish";
import { ghError, type GhClient } from "./gh";
import { contextQuery, PR_FOR_BRANCH } from "./queries";
import { permissionOf } from "./parse";
import type { GhContext, GhRepoRef } from "./types";

const git = async (cwd: string, args: string[], signal?: AbortSignal) => {
    const r = await runGit(cwd, args, false, signal);
    return r.code ? undefined : r.out.trimEnd();
};

export interface FolderRemotes {
    /** Each GitHub repository once, with the remote that points at it (upstream, then the branch's, then origin, then the first). */
    remotes: { remote: string; repo: string }[];
    /** The current branch and the remote it tracks. */
    branch?: string;
    upstream?: string;
    merge?: string;
}

/** The folder's GitHub remotes. Throws not_git, or not_github when none is on github.com. */
export async function folderRemotes(cwd: string, signal?: AbortSignal): Promise<FolderRemotes> {
    const top = await git(cwd, ["rev-parse", "--show-toplevel"], signal);
    if (!top) throw ghError("not_git", "This folder isn't a Git repository.");
    const [urls, branch] = await Promise.all([git(cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"], signal), git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal)]);
    const [upstream, merge] = branch ? await Promise.all([git(cwd, ["config", "--get", `branch.${branch}.remote`], signal), git(cwd, ["config", "--get", `branch.${branch}.merge`], signal)]) : [undefined, undefined];
    const all: { remote: string; repo: string }[] = [];
    for (const line of (urls ?? "").split("\n")) {
        const m = /^remote\.(.+)\.url (.+)$/.exec(line);
        const repo = m && githubRepo(m[2]!);
        if (m && repo) all.push({ remote: m[1]!, repo });
    }
    if (!all.length) throw ghError("not_github", "This project isn't on GitHub.");
    const rank = (r: string) => (r === "upstream" ? 0 : r === upstream ? 1 : r === "origin" ? 2 : 3);
    all.sort((a, b) => rank(a.remote) - rank(b.remote));
    const seen = new Set<string>();
    const remotes = all.filter((r) => !seen.has(r.repo.toLowerCase()) && (seen.add(r.repo.toLowerCase()), true));
    return { remotes, ...(branch ? { branch } : {}), ...(upstream ? { upstream } : {}), ...(merge ? { merge } : {}) };
}

export async function readContext(gh: GhClient, cwd: string, signal?: AbortSignal): Promise<GhContext> {
    const f = await folderRemotes(cwd, signal);
    const vars: Record<string, string> = {};
    f.remotes.forEach((r, i) => {
        const [o, n] = r.repo.split("/");
        vars[`o${i}`] = o!;
        vars[`n${i}`] = n!;
    });
    // A remote whose repository is gone, or that this account can't see, is left out; the others stay. Any other
    // refusal (single sign-on, the limit) is the page's to show.
    const d = await gh.graphql(contextQuery(f.remotes.length), vars, { signal, tolerate: (path, type) => /^r\d+$/.test(path) && type === "NOT_FOUND" });
    const repos: GhRepoRef[] = [];
    const perms = new Map<string, string>();
    f.remotes.forEach((r, i) => {
        const v = d?.[`r${i}`];
        if (!v?.nameWithOwner) return;
        const repo = String(v.nameWithOwner);
        if (repos.some((x) => x.repo.toLowerCase() === repo.toLowerCase())) return;
        perms.set(repo, v.viewerPermission);
        repos.push({
            repo,
            remote: r.remote,
            ...(v.isFork ? { fork: true } : {}),
            ...(v.parent?.nameWithOwner ? { parent: String(v.parent.nameWithOwner) } : {}),
            private: v.isPrivate === true,
            ...(v.isArchived ? { archived: true } : {}),
            hasIssues: v.hasIssuesEnabled === true,
            ...(v.defaultBranchRef?.name ? { defaultBranch: String(v.defaultBranchRef.name) } : {}),
            permission: permissionOf(v.viewerPermission),
        });
    });
    if (!repos.length) throw ghError("not_found", `${f.remotes[0]!.repo} isn't on GitHub, or this account can't see it.`);
    // The remotes were ranked: upstream's, then the branch's upstream's, then origin's.
    const repo = repos[0]!.repo;
    return { repos, repo, viewer: String(d?.viewer?.login ?? ""), permission: permissionOf(perms.get(repo)), ...(gh.rate() ? { rate: gh.rate() } : {}) };
}

/** The open pull request whose head is the folder's current branch, in the context's repository (or its fork). */
export async function readPrForBranch(gh: GhClient, cwd: string, ctx: GhContext, signal?: AbortSignal): Promise<{ repo: string; number: number } | undefined> {
    const f = await folderRemotes(cwd, signal);
    if (!f.branch) return undefined;
    const branch = f.merge?.startsWith("refs/heads/") ? f.merge.slice(11) : f.branch;
    // Where the branch is pushed: its upstream remote's repository, else the context's.
    const pushed = (f.upstream && f.remotes.find((r) => r.remote === f.upstream)?.repo) || ctx.repo;
    // A fork's pull requests are usually in what it was forked from, which may not be a remote here.
    const targets = [...new Set([ctx.repo, ...ctx.repos.map((r) => r.repo), ...ctx.repos.flatMap((r) => (r.parent ? [r.parent] : []))])];
    for (const target of targets) {
        const [owner, name] = target.split("/");
        const d = await gh.graphql(PR_FOR_BRANCH, { owner, name, branch }, { signal });
        const hit = (d?.repository?.pullRequests?.nodes ?? []).find((n: any) => String(n?.headRepository?.nameWithOwner ?? "").toLowerCase() === pushed.toLowerCase());
        if (hit && Number.isSafeInteger(hit.number)) return { repo: target, number: hit.number };
    }
    return undefined;
}
