// A pull request's diff (docs/pull-requests.md, "Files"): read with Git in the folder after fetching the pull
// request's head and base into Cavvy's own refs (refs/cavvy/pr/<n>/head and …/base), from the remote whose URL
// points at the repository, by Fetch's rules (src/server/git-sync.ts: the URL checked, no hooks, tags or
// submodules, Git run away from the work tree). GitHub's copy is used instead when the folder isn't trusted, the
// fetch failed, or the clone is shallow or partial; it says why (`why`).

import { isTrusted } from "../config/trust";
import { cleanGitText, githubRepo, remoteUrl, runGit } from "../server/git-publish";
import { gitRangeChanges, replyLines } from "../server/git-changes";
import { gitReason } from "../server/git-sync";
import type { DiffHunk, DiffLine, GitChangesInfo, GitFileDiff } from "../server/protocol";
import { redact } from "../util/redact";
import { ghError, isGhError, type GhClient } from "./gh";
import { PR_FILES, PR_HEAD } from "./queries";
import type { GhDiffOptions, GhPrDiff, GhPrFile, GhTarget, GhViewedState } from "./types";

const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
/** GitHub's copy: 100 files a page, at most 3,000 files. */
const GITHUB_PAGES = 30;
/** Pages of viewed states read (100 files each). */
const VIEWED_PAGES = 30;

export interface PrFilesInfo {
    head: string;
    base: string;
    baseRef: string;
    changedFiles: number;
    viewed: Map<string, GhViewedState>;
}

/** The pull request's head and base, and the viewer's viewed state of each file (1 point per 100 files). */
export async function prFilesInfo(gh: GhClient, t: GhTarget, number: number): Promise<PrFilesInfo> {
    const [owner, name] = t.repo.split("/");
    const viewed = new Map<string, GhViewedState>();
    let after: string | undefined;
    let first: any;
    for (let page = 0; page < VIEWED_PAGES; page++) {
        const d = await gh.graphql(PR_FILES, { owner, name, number, after: after ?? null }, { signal: t.signal, notFound: `#${number} isn't in ${t.repo}, or you can't see it.` });
        const pr = d?.repository?.pullRequest;
        if (!pr) throw ghError("not_found", `#${number} isn't in ${t.repo}, or you can't see it.`);
        first ??= pr;
        for (const f of pr.files?.nodes ?? []) {
            if (typeof f?.path !== "string") continue;
            const v = String(f.viewerViewedState ?? "").toLowerCase();
            viewed.set(f.path, v === "viewed" ? "viewed" : v === "dismissed" ? "dismissed" : "unviewed");
        }
        if (!pr.files?.pageInfo?.hasNextPage) break;
        after = pr.files.pageInfo.endCursor;
    }
    return { head: String(first.headRefOid), base: String(first.baseRefOid), baseRef: String(first.baseRefName ?? ""), changedFiles: Number(first.changedFiles) || 0, viewed };
}

type Local = { ok: true; remote: string; url: string } | { ok: false; why: GhPrDiff["why"]; note?: string };

const git = async (cwd: string, args: string[], signal?: AbortSignal) => {
    const r = await runGit(cwd, args, false, signal);
    return r.code ? undefined : r.out.trimEnd();
};

/** Whether Git can read the diff here, and from which remote; or why GitHub's copy is shown. */
async function localWay(t: GhTarget): Promise<Local> {
    if (!isTrusted(t.cwd)) return { ok: false, why: "untrusted" };
    if ((await git(t.cwd, ["rev-parse", "--is-shallow-repository"], t.signal)) === "true") return { ok: false, why: "shallow" };
    if (await git(t.cwd, ["config", "--get", "extensions.partialclone"], t.signal)) return { ok: false, why: "shallow" };
    const urls = (await git(t.cwd, ["config", "--get-regexp", "^remote\\..*\\.url$"], t.signal)) ?? "";
    let remote: string | undefined;
    for (const line of urls.split("\n")) {
        const m = /^remote\.(.+)\.url (.+)$/.exec(line);
        if (m && githubRepo(m[2]!)?.toLowerCase() === t.repo.toLowerCase()) {
            remote = m[1]!;
            break;
        }
    }
    if (!remote) return { ok: false, why: "fetch_failed", note: `No remote here points at ${t.repo}.` };
    if ((await git(t.cwd, ["config", "--get", `remote.${remote}.promisor`], t.signal)) === "true") return { ok: false, why: "shallow" };
    try {
        return { ok: true, remote, url: await remoteUrl(t.cwd, remote, false, t.signal) };
    } catch (e) {
        return { ok: false, why: "fetch_failed", note: cleanGitText(e instanceof Error ? e.message : String(e), 300) };
    }
}

const hasCommit = async (cwd: string, sha: string, signal?: AbortSignal) => (await runGit(cwd, ["cat-file", "-e", `${sha}^{commit}`], false, signal)).code === 0;

/**
 * The commits into refs/cavvy/pr/<n>/…: fetched by their ids (GitHub serves any commit of the repository's), those
 * already here only pointed at. Throws with Git's reason when the fetch fails.
 */
export async function fetchPr(t: GhTarget, way: { remote: string; url: string }, number: number, want: { head: string; base: string; extra?: string }): Promise<void> {
    const refs: [string, string][] = [
        [want.head, `refs/cavvy/pr/${number}/head`],
        [want.base, `refs/cavvy/pr/${number}/base`],
        ...(want.extra ? ([[want.extra, `refs/cavvy/pr/${number}/since`]] as [string, string][]) : []),
    ];
    const missing: string[] = [];
    for (const [sha] of refs) if (!(await hasCommit(t.cwd, sha, t.signal))) missing.push(sha);
    if (missing.length) {
        // The commits only, into no ref: the refs are written below, where a symbolic one isn't followed.
        const r = await runGit(
            t.cwd,
            ["-c", "fetch.recurseSubmodules=false", "-c", "submodule.recurse=false", "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", way.url, ...missing],
            true,
            t.signal,
        );
        if (r.code) throw new Error(gitReason(r.err + r.out) || "Git couldn't fetch the pull request.");
    }
    // A repository can hold anything under refs/cavvy: --no-deref replaces a symbolic ref there rather than writing through it.
    for (const [sha, ref] of refs) {
        const r = await runGit(t.cwd, ["update-ref", "--no-deref", ref, sha], false, t.signal);
        if (r.code) throw new Error(gitReason(r.err + r.out) || "Git couldn't keep the pull request's commits.");
    }
}

/** Cavvy's refs for these pull requests, deleted: they're merged or closed. */
export async function dropPrRefs(cwd: string, numbers: number[]): Promise<void> {
    const listed = (await git(cwd, ["for-each-ref", "--format=%(refname)", "refs/cavvy/pr/"])) ?? "";
    const gone = listed.split("\n").filter((ref) => numbers.includes(Number(/^refs\/cavvy\/pr\/(\d+)\//.exec(ref)?.[1])));
    for (const ref of gone) await runGit(cwd, ["update-ref", "--no-deref", "-d", ref], false);
}

/** The pull requests Cavvy keeps refs for in this folder. */
export async function prRefNumbers(cwd: string): Promise<number[]> {
    const listed = (await git(cwd, ["for-each-ref", "--format=%(refname)", "refs/cavvy/pr/"])) ?? "";
    return [...new Set(listed.split("\n").map((ref) => Number(/^refs\/cavvy\/pr\/(\d+)\//.exec(ref)?.[1])).filter((n) => Number.isSafeInteger(n) && n > 0))];
}

export interface DiffCache {
    get(key: string): GitHubFiles | undefined;
    set(key: string, v: GitHubFiles): void;
}
type GitHubFiles = { files: GitFileDiff[]; more: number; mergeBase?: string };

/** The pull request's diff at `o.head`, as GhPrDiff. */
export async function prDiff(gh: GhClient, t: GhTarget, number: number, o: GhDiffOptions, info: PrFilesInfo, cache?: DiffCache): Promise<GhPrDiff> {
    if (!SHA.test(o.head)) throw ghError("invalid", "That isn't a commit id.");
    const range = o.range ?? { kind: "all" };
    if (range.kind !== "all" && !SHA.test(range.sha)) throw ghError("invalid", "That isn't a commit id.");
    const way = await localWay(t);
    let why: GhPrDiff["why"];
    let note: string | undefined;
    if (way.ok) {
        try {
            return await localDiff(t, number, o, info, way);
        } catch (e) {
            if (isGhError(e)) throw e;
            why = "fetch_failed";
            note = cleanGitText(e instanceof Error ? e.message : String(e), 300);
        }
    } else {
        why = way.why;
        note = way.note;
    }
    // GitHub's copy is of its current head only.
    if (o.head !== info.head && range.kind === "all") throw ghError("stale", "New commits arrived. Show changes to see them.");
    return githubDiff(gh, t, number, o, info, why, note, cache);
}

function withViewed(files: GitFileDiff[], info: PrFilesInfo): GhPrFile[] {
    return files.map((f) => ({ ...f, viewed: info.viewed.get(f.path) ?? (f.from ? info.viewed.get(f.from) : undefined) ?? "unviewed" }));
}

/**
 * How much of one file's diff is made (GhDiffOptions.whole): all of it for a file asked for by itself. In a list cut
 * to `lines`, a file with more than that is left for its own request whatever it has (cut, below), so one line past
 * the budget says as much as all of them, without making tens of thousands of lines to throw away.
 */
export function fileLines(o: Pick<GhDiffOptions, "whole" | "path" | "lines">): number | undefined {
    if (!o.whole) return undefined;
    return o.path !== undefined || o.lines === undefined ? Number.MAX_SAFE_INTEGER : o.lines + 1;
}

function cut(files: GitFileDiff[], o: GhDiffOptions): GitFileDiff[] {
    if (o.lines === undefined || o.path !== undefined) return files;
    return replyLines({ repo: true, scope: "commit", files, added: 0, removed: 0, tracked: true, bases: [], more: 0 } as GitChangesInfo, { lines: o.lines }).files;
}

async function localDiff(t: GhTarget, number: number, o: GhDiffOptions, info: PrFilesInfo, way: { remote: string; url: string }): Promise<GhPrDiff> {
    const range = o.range ?? { kind: "all" };
    const since = range.kind === "since" ? range.sha : undefined;
    // A fetch that fails goes to GitHub's copy (prDiff), which says when a version is gone.
    await fetchPr(t, way, number, { head: o.head, base: info.base, extra: since });
    let from: string;
    let rewritten = false;
    let base: string;
    if (range.kind === "all") {
        const mb = await git(t.cwd, ["merge-base", info.base, o.head], t.signal);
        if (!mb || !SHA.test(mb)) throw new Error("Git couldn't find where the pull request starts.");
        from = mb;
        base = mb;
    } else if (range.kind === "since") {
        const ancestor = (await runGit(t.cwd, ["merge-base", "--is-ancestor", range.sha, o.head], false, t.signal)).code === 0;
        rewritten = !ancestor;
        from = range.sha;
        base = range.sha;
    } else {
        if ((await runGit(t.cwd, ["merge-base", "--is-ancestor", range.sha, o.head], false, t.signal)).code !== 0) throw ghError("invalid", "That commit isn't in this pull request.");
        const parent = await git(t.cwd, ["rev-parse", "-q", "--verify", `${range.sha}^1`], t.signal);
        from = parent && SHA.test(parent) ? parent : "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
        base = from;
    }
    const to = range.kind === "commit" ? range.sha : o.head;
    const r = await gitRangeChanges(t.cwd, { from, to, path: o.path }, { ignoreWhitespace: o.ignoreWhitespace, full: o.full, maxLines: fileLines(o) });
    const files = cut(r.files, o);
    return {
        repo: t.repo,
        number,
        head: o.head,
        base,
        range,
        source: "local",
        ...(rewritten ? { rewritten: true } : {}),
        files: withViewed(files, info),
        ...(r.more ? { more: r.more } : {}),
        added: r.added,
        removed: r.removed,
    };
}

/** A unified diff's hunks (GitHub's `patch`), with line numbers. */
export function parsePatch(patch: string): DiffHunk[] {
    const hunks: DiffHunk[] = [];
    let h: DiffHunk | undefined;
    let a = 0;
    let b = 0;
    for (const line of patch.split("\n")) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
        if (m) {
            h = { oldStart: Number(m[1]), oldLines: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLines: m[4] === undefined ? 1 : Number(m[4]), lines: [] };
            hunks.push(h);
            a = h.oldStart;
            b = h.newStart;
            continue;
        }
        if (!h || line.startsWith("\\")) continue;
        const text = redact(line.slice(1));
        let l: DiffLine;
        if (line.startsWith("+")) l = { t: "add", text, b: b++ };
        else if (line.startsWith("-")) l = { t: "del", text, a: a++ };
        else if (line.startsWith(" ")) l = { t: "ctx", text, a: a++, b: b++ };
        else continue;
        h.lines.push(l);
    }
    return hunks;
}

/** A file of GitHub's (REST: pulls/files, commits, compare) as the diff shows it. */
export function githubFileOf(f: any): GitFileDiff {
    const status = String(f?.status ?? "modified");
    const path = String(f?.filename ?? "");
    const added = Number(f?.additions) || 0;
    const removed = Number(f?.deletions) || 0;
    const change: GitFileDiff["change"] = status === "added" ? "added" : status === "removed" ? "deleted" : status === "renamed" ? "renamed" : "modified";
    const out: GitFileDiff = { path, status: change === "added" ? "added" : change === "deleted" ? "deleted" : "modified", change, added, removed, hunks: [] };
    if (change === "renamed" && typeof f?.previous_filename === "string") out.from = f.previous_filename;
    if (typeof f?.patch === "string" && f.patch) out.hunks = parsePatch(f.patch);
    else if (added || removed) out.note = "Too large to show here";
    else if (change === "renamed") out.note = "Contents unchanged";
    else if (status !== "unchanged") out.note = "Binary file";
    return out;
}

async function githubDiff(gh: GhClient, t: GhTarget, number: number, o: GhDiffOptions, info: PrFilesInfo, why: GhPrDiff["why"], note: string | undefined, cache?: DiffCache): Promise<GhPrDiff> {
    const range = o.range ?? { kind: "all" };
    const key = `${t.repo}#${number}@${o.head}..${info.base}:${JSON.stringify(range)}`;
    let got = cache?.get(key);
    if (!got) {
        const files: GitFileDiff[] = [];
        let more = 0;
        let mergeBase: string | undefined;
        if (range.kind === "all") {
            for (let page = 1; page <= GITHUB_PAGES; page++) {
                const list = await gh.rest<any[]>("GET", `repos/${t.repo}/pulls/${number}/files?per_page=100&page=${page}`, { signal: t.signal, notFound: `#${number} isn't in ${t.repo}, or you can't see it.` });
                if (!Array.isArray(list)) break;
                files.push(...list.map(githubFileOf));
                if (list.length < 100) break;
            }
            more = Math.max(0, info.changedFiles - files.length);
            // The list is of the pull request as it is now: refused if that isn't the head and base asked about.
            const [owner, name] = t.repo.split("/");
            const now = (await gh.graphql(PR_HEAD, { owner, name, number }, { signal: t.signal }))?.repository?.pullRequest;
            if (now?.headRefOid !== o.head || now?.baseRefOid !== info.base) throw ghError("stale", "New commits arrived. Show changes to see them.");
            // Where they meet, as the local diff says it (GhPrDiff.base): a guide is matched by it. A page past the end
            // leaves the commits and files out and keeps the merge base (measured: 7 KB, not 179 KB, for 321 files).
            const c = await gh.rest("GET", `repos/${t.repo}/compare/${info.base}...${o.head}?per_page=1&page=1000`, { signal: t.signal });
            if (typeof c?.merge_base_commit?.sha !== "string") throw ghError("gh", "GitHub didn't say where the pull request starts.");
            mergeBase = c.merge_base_commit.sha;
        } else {
            const path = range.kind === "commit" ? `repos/${t.repo}/commits/${range.sha}` : `repos/${t.repo}/compare/${range.sha}...${o.head}`;
            let v: any;
            try {
                v = await gh.rest("GET", path, { signal: t.signal });
            } catch (e) {
                if (isGhError(e) && e.code === "not_found") throw ghError("not_found", range.kind === "since" ? "That version is gone." : "That commit isn't in this pull request.");
                throw e;
            }
            // After a force push GitHub compares from where the two versions meet, not the two directly: it can't show this.
            // Only Git here can: an untrusted folder can be trusted (the window offers it); otherwise it's not to be had.
            if (range.kind === "since" && v?.merge_base_commit?.sha !== range.sha) {
                throw why === "untrusted" ? ghError("needs_trust", "Trust this folder to compare with the version you reviewed.") : ghError("not_found", "The version you reviewed can't be compared here.");
            }
            files.push(...(Array.isArray(v?.files) ? v.files : []).map(githubFileOf));
        }
        got = { files, more, ...(mergeBase ? { mergeBase } : {}) };
        cache?.set(key, got);
    }
    let files = got.files;
    if (o.path !== undefined) files = files.filter((f) => f.path === o.path).slice(0, 1);
    files = cut(files, o);
    let added = 0;
    let removed = 0;
    for (const f of got.files) {
        added += f.added;
        removed += f.removed;
    }
    return {
        repo: t.repo,
        number,
        head: o.head,
        base: range.kind === "all" ? (got.mergeBase ?? info.base) : range.sha,
        range,
        source: "github",
        why,
        ...(note ? { note } : {}),
        files: withViewed(files, info),
        ...(got.more ? { more: got.more } : {}),
        added,
        removed,
    };
}
