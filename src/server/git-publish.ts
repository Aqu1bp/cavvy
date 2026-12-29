// GUI-only publishing. Reads are local except explicit dialog discovery and PR refresh.
import { createHash } from "crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { isAbsolute, delimiter, join, sep } from "path";
import { gitArgv, gitEnv, gitNetworkSkipReason, headBranch } from "../util/git";
import { redact } from "../util/redact";
import type { GitPublishInfo, GitPublishRequest, GitPrInfo } from "./protocol";
import { RpcError } from "./rpc-error";

const clean = (s: string, limit = 4000) => redact(s
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[credentials]@")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1[redacted URL parameters]"))
    .slice(0, limit);
const fail = (message: string, code = "git") => new RpcError(clean(message), code);
export const gitPublishTiming = { commandMs: 120_000, killGraceMs: 1000 };

async function checkNetworkTrust(cwd: string) {
    const reason = await gitNetworkSkipReason(cwd);
    if (reason) throw new RpcError(`Trust this folder explicitly before publishing or reading remote state: ${reason}.`, "needs_trust", cwd);
}

async function run(cwd: string, args: string[], network = false, signal?: AbortSignal, extraEnv: Record<string, string> = {}, input?: string): Promise<{ out: string; err: string; code: number }> {
    if (signal?.aborted) throw fail("Publishing cancelled; check the remote before retrying.", "git_cancelled");
    if (network) await checkNetworkTrust(cwd);
    const env = gitEnv();
    delete env.GIT_CONFIG;
    for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_COMMON_DIR", "GIT_NAMESPACE"]) delete env[key];
    if (env.PATH) env.PATH = env.PATH.split(delimiter).filter(isAbsolute).join(delimiter);
    Object.assign(env, { GH_PROMPT_DISABLED: "1", GIT_NO_LAZY_FETCH: "1" }, extraEnv);
    // Only inherited credentials; never consult Cavvy's credential store for gh.
    if (args[0] === "gh") {
        for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) if (process.env[key]) env[key] = process.env[key]!;
        delete env.GH_REPO;
        delete env.GH_HOST;
    }
    if (!network) env.GIT_ALLOW_PROTOCOL = "cavvy-none";
    // A network call runs from an empty folder of its own, git told the repository by --git-dir and that folder as
    // its work tree (whatever core.worktree says): git runs a helper (an ssh command, a credential helper, a proxy)
    // at its work tree's top, so one the user's own settings name by a relative path can't reach the repository's
    // files (#107). In the repository, that's the repository.
    const away = network ? mkdtempSync(join(tmpdir(), "cavvy-net-")) : undefined;
    let gitDir: string | undefined;
    try {
        if (away && args[0] === "git") gitDir = await git(cwd, ["rev-parse", "--absolute-git-dir"], signal);
    } catch (e) {
        rmSync(away!, { recursive: true, force: true });
        throw e;
    }
    const argv = args[0] === "git" ? gitArgv([...(gitDir ? [`--git-dir=${gitDir}`, `--work-tree=${away}`] : []), "-c", "core.hooksPath=/dev/null", ...args.slice(1)]) : args;
    // Resolve with the same sanitized PATH passed to the child; do not fall back
    // to the server's startup PATH when a CLI disappears or PATH changes.
    const executable = Bun.which(argv[0]!, { PATH: env.PATH ?? "", cwd });
    if (!executable) {
        if (away) rmSync(away, { recursive: true, force: true });
        throw fail(`${args[0]} is not installed or could not be started.`, "unavailable");
    }
    let proc;
    try {
        proc = Bun.spawn([executable, ...argv.slice(1)], { cwd: away ?? cwd, env, detached: true, stdin: input === undefined ? "ignore" : Buffer.from(input), stdout: "pipe", stderr: "pipe" });
    } catch {
        if (away) rmSync(away, { recursive: true, force: true });
        throw fail(`${args[0]} is not installed or could not be started.`, "unavailable");
    }
    let stopping: Promise<void> | undefined;
    const kill = (s: "SIGTERM" | "SIGKILL") => {
        try { process.kill(-proc.pid, s); } catch (e) { if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e; }
    };
    const stop = () => {
        if (stopping) return;
        kill("SIGTERM");
        stopping = new Promise((resolve) => setTimeout(() => { kill("SIGKILL"); resolve(); }, gitPublishTiming.killGraceMs));
    };
    const timer = setTimeout(stop, gitPublishTiming.commandMs);
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    try {
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        await stopping;
        if (stopping) throw fail("Publishing timed out or was cancelled; check the remote before retrying.", "git_timeout");
        return { out, err, code };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        if (away) rmSync(away, { recursive: true, force: true });
    }
}
/**
 * One `gh` call with the publish rules: inherited credentials only, no prompts, the folder's network trust checked.
 * `input`: what it reads (`--input -`), so what's sent isn't in the process list, and nothing in it is taken as a file's name.
 */
export function runGh(cwd: string, args: string[], signal?: AbortSignal, input?: string): Promise<{ out: string; err: string; code: number }> {
    return run(cwd, ["gh", ...args], true, signal, {}, input);
}

/** One `git` call with the publish rules (run()): a `network` one needs the folder's network trust and runs away from it. */
export function runGit(cwd: string, args: string[], network: boolean, signal?: AbortSignal): Promise<{ out: string; err: string; code: number }> {
    return run(cwd, ["git", ...args], network, signal);
}
export { clean as cleanGitText };

/** The GitHub repository ("owner/name") the current branch pushes to. */
export async function currentGithubRepo(cwd: string, signal?: AbortSignal): Promise<string | undefined> {
    return githubRepo((await local(cwd, signal)).url);
}

async function git(cwd: string, args: string[], signal?: AbortSignal, network = false, optional = false) {
    const result = await run(cwd, ["git", ...args], network, signal);
    if (result.code && (!optional || (args[0] === "config" && result.code !== 1))) throw fail(result.err + result.out || "Git command failed.");
    return result.code && optional ? "" : result.out.trimEnd();
}
async function branchName(cwd: string, name: string, signal?: AbortSignal) {
    if (!name || name.length > 400 || name.startsWith("-") || /[\x00-\x20\x7f]/.test(name)) throw fail("Invalid branch name.", "invalid");
    await git(cwd, ["check-ref-format", `refs/heads/${name}`], signal);
    return name;
}

/** Parse only ordinary github.com remotes; never emit credentials, query strings or arbitrary link schemes. */
export function githubRepo(url: string): string | undefined {
    if (redact(url) !== url) return undefined;
    const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(url);
    if (!match || [".", ".."].includes(match[1]!) || [".", ".."].includes(match[2]!)) return undefined;
    return `${match[1]}/${match[2]}`;
}

async function local(cwd: string, signal?: AbortSignal) {
    await checkNetworkTrust(cwd);
    const [branch, sha, remoteNames] = await Promise.all([
        git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal, false, true),
        git(cwd, ["rev-parse", "--verify", "HEAD"], signal),
        git(cwd, ["remote"], signal),
    ]);
    if (!branch) throw fail("Check out a branch to push.", "invalid");
    const [, upstreamRemote, merge] = await Promise.all([
        branchName(cwd, branch, signal),
        git(cwd, ["config", "--get", `branch.${branch}.remote`], signal, false, true),
        git(cwd, ["config", "--get", `branch.${branch}.merge`], signal, false, true),
    ]);
    const remotes = remoteNames.split("\n").filter(Boolean);
    const hasUpstream = Boolean(upstreamRemote && merge);
    const remote = hasUpstream ? upstreamRemote : remotes.length === 1 && remotes[0] === "origin" ? "origin" : "";
    // Said as fetching says it (git-sync.ts fetchRemote): the GUI puts "Can't push:" before it.
    if (!remote) throw fail(remotes.length ? "Set an upstream for this branch to choose which remote to push to." : "This repository has no remote.", "no_remote");
    if (!remotes.includes(remote)) throw fail(`This branch's upstream remote ${remote} doesn't exist.`, "no_remote");
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) throw fail("Use a remote with a plain name.", "invalid");
    if (hasUpstream && !merge.startsWith("refs/heads/")) throw fail("The upstream is not a branch.", "invalid");
    const [target, url, tracking] = await Promise.all([
        branchName(cwd, hasUpstream ? merge.slice(11) : branch, signal),
        remoteUrl(cwd, remote, true, signal),
        git(cwd, ["rev-parse", "--symbolic-full-name", "@{upstream}"], signal, false, true),
    ]);
    let ahead: number | undefined, behind: number | undefined;
    // No upstream set, but the remote has the branch already (as last fetched): counted against it, so it isn't called
    // a new branch.
    const against = tracking || (!hasUpstream && (await git(cwd, ["rev-parse", "--verify", "--quiet", `refs/remotes/${remote}/${target}`], signal, false, true)) ? `refs/remotes/${remote}/${target}` : "");
    if (against) {
        const counts = await git(cwd, ["rev-list", "--left-right", "--count", `${sha}...${against}`, "--"], signal, false, true);
        if (/^\d+\s+\d+$/.test(counts)) [ahead, behind] = counts.split(/\s+/).map(Number);
    }
    const fingerprint = createHash("sha256").update(JSON.stringify({ branch, sha, remote, target, url, hasUpstream })).digest("hex");
    return { branch, sha, remote, target, url, hasUpstream, ahead, behind, fingerprint };
}
/**
 * The one URL git uses for `remote` (its push URL when `push`), checked as publishing checks it: no URL rewrite
 * applies, one ordinary URL, and a relative folder path made absolute (network calls run elsewhere: run()).
 */
export async function remoteUrl(cwd: string, remote: string, push: boolean, signal?: AbortSignal): Promise<string> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(remote)) throw fail("Use a remote with a plain name.", "invalid");
    const [configuredPushUrls, configuredUrls, rewrites] = await Promise.all([
        push ? git(cwd, ["config", "--includes", "-z", "--get-all", `remote.${remote}.pushurl`], signal, false, true) : "",
        git(cwd, ["config", "--includes", "-z", "--get-all", `remote.${remote}.url`], signal, false, true),
        git(cwd, ["config", "--includes", "-z", "--get-regexp", "^url\\..*\\.(insteadof|pushinsteadof)$"], signal, false, true),
    ]);
    const configValues = (value: string) => value ? value.split("\0").slice(0, -1) : [];
    const fetchUrls = configValues(configuredUrls);
    const pushUrls = configValues(configuredPushUrls);
    // Refuse applicable rewrites in *any* scope, even with explicit trust.
    // Reusing get-url's expanded output would apply insteadOf a second time.
    // Also inspect fetch URLs: pushInsteadOf operates on them when no pushurl exists.
    for (const entry of rewrites.split("\0").filter(Boolean)) {
        const newline = entry.indexOf("\n");
        if (newline < 0) throw fail("Cannot verify Git URL rewrite configuration.", "invalid");
        const prefix = entry.slice(newline + 1);
        if ([...fetchUrls, ...pushUrls].some((url) => url.startsWith(prefix))) {
            throw fail(`Git rewrites this remote's URL (insteadOf). ${push ? "Push" : "Fetch"} from a terminal.`, "invalid");
        }
    }
    const urls = pushUrls.length ? pushUrls : fetchUrls;
    if (urls.length !== 1 || !urls[0] || /[\x00-\x20\x7f]/.test(urls[0]) || urls[0].startsWith("-") || urls[0].includes("::")) throw fail(`Use one ordinary ${push ? "push " : ""}URL for this remote.`, "invalid");
    // A relative folder path, from the work tree's top, where git read it: the network calls run elsewhere (run()). Not
    // normalized, so the system follows links before a `..` as it did there. Git reads ~ as home wherever it runs.
    let url = urls[0];
    // On Windows, one with a drive and no root (C:x) or a root and no drive (\x) is the current drive's: whose that is
    // differs where the calls run.
    if (localPath(url) && process.platform === "win32" && (/^[A-Za-z]:(?![\\/])/.test(url) || /^[\\/](?![\\/])/.test(url))) {
        throw fail("Use a full path for this remote, with its drive.", "invalid");
    }
    if (localPath(url) && !isAbsolute(url) && !url.startsWith("~")) url = `${await git(cwd, ["rev-parse", "--show-toplevel"], signal)}${sep}${url}`;
    return url;
}
/** Whether a remote URL is a folder's path, as git tells: no scheme://, and no host: before a slash (scp-like ssh). */
function localPath(url: string): boolean {
    if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) return false;
    if (process.platform === "win32" && /^[A-Za-z]:/.test(url)) return true;
    const colon = url.indexOf(":");
    return colon === -1 || (url.indexOf("/") !== -1 && url.indexOf("/") < colon);
}
/** Where a push would go now (git only, no network), with the fingerprint gitPublish checks. */
export async function gitPushTarget(cwd: string, signal?: AbortSignal) {
    const t = await local(cwd, signal);
    return { branch: clean(t.branch), sha: t.sha, remote: clean(t.remote), target: clean(t.target), url: clean(t.url), fingerprint: t.fingerprint };
}

/**
 * A push that needs the user's explicit go-ahead: to the remote's default branch, or to main or master, from a local
 * branch of one of those names or not. A remote that doesn't say which is its default (no HEAD, or one on a branch
 * not made yet) leaves main and master: a new feature branch isn't held up by it.
 */
export function guarded(info: { branch: string; target: string }, base: string | undefined): boolean {
    const names = ["main", "master", ...(base ? [base] : [])];
    return names.includes(info.branch) || names.includes(info.target);
}

async function defaultBranch(cwd: string, url: string, signal?: AbortSignal) {
    // Query the actual push destination, not a potentially stale origin/HEAD.
    const refs = await git(cwd, ["ls-remote", "--symref", "--", url, "HEAD"], signal, true);
    const name = /^ref: refs\/heads\/(.+)\tHEAD$/m.exec(refs)?.[1];
    return name ? branchName(cwd, name, signal) : undefined;
}
/** How the GitHub CLI stands here: usable, installed but signed out (a sign-in is all that's missing), or not installed. */
export async function ghState(cwd: string, signal?: AbortSignal): Promise<"ready" | "signed-out" | "missing"> {
    try { return (await run(cwd, ["gh", "auth", "status", "--hostname", "github.com"], true, signal)).code === 0 ? "ready" : "signed-out"; }
    catch (e) { if (e instanceof RpcError && e.code === "unavailable") return "missing"; throw e; }
}
async function ghReady(cwd: string, signal?: AbortSignal): Promise<boolean> {
    return (await ghState(cwd, signal)) === "ready";
}
async function prView(cwd: string, repo: string, branch: string, signal?: AbortSignal): Promise<GitPrInfo | undefined> {
    // Asked for by head owner and branch (owner:branch), so other owners' PRs from a branch of the same name (forks)
    // can't crowd this repository's out of a page before it's filtered (#107). A branch has one open PR per base,
    // so a page holds it. The one picked is then read by its number (`pr view 123` is PR #123, never branch "123").
    const [owner, name] = repo.split("/");
    // Open ones first, then the most recently updated of the rest: a page of 100 newer closed ones can't hide an open one.
    const list = async (state: "open" | "all") => {
        const listed = await run(cwd, ["gh", "api", "--hostname", "github.com", "--method", "GET", `repos/${repo}/pulls`, "-f", `head=${owner}:${branch}`, "-f", `state=${state}`, "-f", "sort=updated", "-f", "direction=desc", "-f", "per_page=100"], true, signal);
        if (listed.code) throw fail(listed.err + listed.out || "Could not read pull request state.", "gh");
        let values;
        try { values = JSON.parse(listed.out); } catch { throw fail("gh returned invalid pull request state.", "gh"); }
        if (!Array.isArray(values)) throw fail("gh returned invalid pull request state.", "gh");
        return values;
    };
    const valid = (values: any[]) => values.filter((value) => value && Number.isSafeInteger(value.number) && value.head?.ref === branch
        && typeof value.head?.repo?.owner?.login === "string" && value.head.repo.owner.login.toLowerCase() === owner!.toLowerCase()
        && typeof value.head?.repo?.name === "string" && value.head.repo.name.toLowerCase() === name!.toLowerCase()
        && ["open", "closed"].includes(value.state));
    let candidates = valid(await list("open"));
    if (!candidates.length) candidates = valid(await list("all"));
    candidates.sort((a, b) => Number(b.state === "open") - Number(a.state === "open")
        || (Date.parse(b.updated_at) || 0) - (Date.parse(a.updated_at) || 0) || b.number - a.number);
    if (!candidates[0]) return undefined;
    const result = await run(cwd, ["gh", "pr", "view", String(candidates[0].number), "--repo", `https://github.com/${repo}`, "--json", "number,url,title,state,isDraft,statusCheckRollup,headRefName,headRepository,headRepositoryOwner"], true, signal);
    if (result.code) throw fail(result.err + result.out || "Could not read pull request state.", "gh");
    let value;
    try { value = JSON.parse(result.out); } catch { throw fail("gh returned invalid pull request state.", "gh"); }
    const url = `https://github.com/${repo}/pull/${candidates[0].number}`;
    if (!value || value.number !== candidates[0].number || typeof value.url !== "string" || value.url.toLowerCase() !== url.toLowerCase() || value.headRefName !== branch
        || typeof value.headRepositoryOwner?.login !== "string" || value.headRepositoryOwner.login.toLowerCase() !== owner!.toLowerCase()
        || typeof value.headRepository?.name !== "string" || value.headRepository.name.toLowerCase() !== name!.toLowerCase()
        || !["OPEN", "MERGED", "CLOSED"].includes(value.state) || typeof value.title !== "string" || typeof value.isDraft !== "boolean") throw fail("gh returned invalid pull request state.", "gh");
    return { number: value.number, url, title: clean(value.title, 500), state: value.state === "OPEN" && value.isDraft ? "draft" : value.state.toLowerCase(), checks: Array.isArray(value.statusCheckRollup) ? value.statusCheckRollup.length : 0 };
}

export async function gitPrState(cwd: string, signal?: AbortSignal, expectedBranch?: string): Promise<GitPrInfo | undefined> {
    // On no branch (a new chat's own worktree before its agent makes one): no pull request to look for.
    await checkNetworkTrust(cwd);
    if (!(await git(cwd, ["symbolic-ref", "--quiet", "HEAD"], signal, false, true))) return undefined;
    const info = await local(cwd, signal);
    if (expectedBranch !== undefined && expectedBranch !== info.branch) return undefined;
    const repo = githubRepo(info.url);
    if (!repo || !(await ghReady(cwd, signal))) return undefined;
    const pr = await prView(cwd, repo, info.target, signal);
    if (!pr) return undefined;
    // A checkout may finish while gh is running. If HEAD isn't plain, ask Git
    // again. Two unknown branch names don't establish that we're still there.
    const now = headBranch(cwd) ?? await git(cwd, ["symbolic-ref", "--quiet", "--short", "HEAD"], signal, false, true);
    return now === info.branch ? pr : undefined;
}

export async function gitPublishInfo(cwd: string, signal?: AbortSignal): Promise<GitPublishInfo> {
    const info = await local(cwd, signal);
    const base = await defaultBranch(cwd, info.url, signal);
    const repo = githubRepo(info.url);
    const state = repo ? await ghState(cwd, signal) : "missing";
    const gh = state === "ready";
    let pr: GitPrInfo | undefined, prError: string | undefined;
    if (gh) {
        try { pr = await prView(cwd, repo!, info.target, signal); }
        catch (e) {
            if (e instanceof RpcError && e.code === "needs_trust") throw e;
            prError = clean(e instanceof Error ? e.message : String(e));
        }
    }
    const baseRef = base ? `refs/remotes/${info.remote}/${base}` : undefined;
    const baseSha = baseRef ? await git(cwd, ["rev-parse", "--verify", baseRef], signal, false, true) : "";
    const log = await git(cwd, ["log", "--no-show-signature", "--no-use-mailmap", "-30", "--format=%s%n%b", baseSha ? `${baseSha}..${info.sha}` : "-1", ...(baseSha ? [] : [info.sha]), "--"], signal);
    const text = clean(log, 16000);
    return {
        fingerprint: info.fingerprint, branch: clean(info.branch), remote: clean(info.remote), target: clean(info.target), destination: clean(info.url),
        ahead: info.ahead, behind: info.behind, hasUpstream: info.hasUpstream, base: base && clean(base),
        protected: guarded(info, base),
        defaultUnknown: !base, gh, ...(state === "signed-out" ? { ghSignedOut: true } : {}), pr, prError, title: text.split("\n")[0]?.slice(0, 250) || clean(info.branch), body: text,
        compareUrl: repo && redact(info.target) === info.target && (!base || redact(base) === base) ? `https://github.com/${repo}/compare/${base ? `${encodeURIComponent(base)}...` : ""}${encodeURIComponent(info.target)}?expand=1` : undefined,
    };
}

/**
 * The ref a remote's fetch refspecs map `ref` to, as git does for a push's tracking ref: the first positive one whose
 * source matches (a `*` taking any part), none when a negative one (`^src`) matches it.
 */
export function trackingRefs(refspecs: string[], ref: string): string[] {
    const match = (pattern: string) => {
        const star = pattern.indexOf("*");
        if (star === -1) return pattern === ref ? "" : undefined;
        const [head, tail] = [pattern.slice(0, star), pattern.slice(star + 1)];
        return ref.length >= head.length + tail.length && ref.startsWith(head) && ref.endsWith(tail) ? ref.slice(head.length, ref.length - tail.length) : undefined;
    };
    const specs = refspecs.map((spec) => spec.trim()).filter(Boolean);
    if (specs.some((spec) => spec.startsWith("^") && match(spec.slice(1)) !== undefined)) return [];
    for (const spec of specs) {
        if (spec.startsWith("^")) continue;
        const [src, dst] = spec.replace(/^\+/, "").split(":");
        const part = src ? match(src) : undefined;
        if (part === undefined || !dst) continue;
        const target = dst.includes("*") ? dst.replace("*", part) : dst;
        if (target.startsWith("refs/")) return [target];
    }
    return [];
}

/**
 * The push, to the URL checked and confirmed: not by the remote's name, which git would look up again (a URL or
 * push URL changed since). A URL rewrite (insteadOf, pushInsteadOf) added since would still apply to it, so a
 * pre-push hook of Cavvy's own compares the URL git resolved with that one, and refuses any other before
 * anything is sent (#107).
 */
async function pushTo(cwd: string, info: { remote: string; target: string; url: string; sha: string }, signal?: AbortSignal) {
    const hooks = mkdtempSync(join(tmpdir(), "cavvy-push-"));
    try {
        const hook = join(hooks, "pre-push");
        writeFileSync(hook, '#!/bin/sh\n# Cavvy: push only to the destination that was checked and confirmed.\n[ "$2" = "$CAVVY_PUSH_URL" ] && exit 0\necho "The push destination changed after it was checked (a Git URL rewrite?); nothing was pushed. Reopen the dialog." >&2\nexit 1\n');
        chmodSync(hook, 0o700);
        // Git skips a hook it can't run (a temp folder mounted noexec) and pushes anyway: it must run here first.
        // Git for Windows runs hooks with its own sh, whatever their mode.
        const runs = () => {
            try { return Bun.spawnSync([hook, info.remote, info.url], { env: { PATH: process.env.PATH ?? "", CAVVY_PUSH_URL: info.url }, stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exitCode === 0; }
            catch { return false; }
        };
        if (process.platform !== "win32" && !runs()) throw fail("Cavvy couldn't run its check of the push destination (is the temporary folder mounted noexec?); nothing was pushed.");
        const result = await run(cwd, ["git", "-c", `core.hooksPath=${hooks}`, "-c", "push.followTags=false", "-c", "push.pushOption=", "push", "--porcelain", "--no-force", "--no-follow-tags", "--recurse-submodules=no", "--", info.url, `${info.sha}:refs/heads/${info.target}`], true, signal, { CAVVY_PUSH_URL: info.url });
        // Pushed to the URL, git leaves the remote's tracking branches as they were: updated as a push to the remote
        // would have (by its fetch refspecs), so ahead/behind stay right.
        if (!result.code) {
            const fetch = await git(cwd, ["config", "--get-all", `remote.${info.remote}.fetch`], signal, false, true);
            for (const ref of trackingRefs(fetch.split("\n"), `refs/heads/${info.target}`)) await git(cwd, ["update-ref", ref, info.sha], signal, false, true);
        }
        return result;
    } finally {
        rmSync(hooks, { recursive: true, force: true });
    }
}

export async function gitPublish(cwd: string, request: GitPublishRequest, signal?: AbortSignal): Promise<{ pr?: GitPrInfo; created?: true }> {
    const info = await local(cwd, signal);
    if (info.fingerprint !== request.fingerprint) throw fail("The branch, commit or destination changed. Reopen the dialog.", "stale");
    const base = await defaultBranch(cwd, info.url, signal);
    if (guarded(info, base) && request.confirmProtected !== true) throw fail("Confirm pushing to the protected branch.", "protected_branch");
    const repo = githubRepo(info.url);
    let existing: GitPrInfo | undefined;
    if (request.action === "pr") {
        await branchName(cwd, request.base ?? "", signal);
        if (!request.title?.trim() || request.title.length > 250 || (request.body?.length ?? 0) > 16000 || /\0/.test(request.title + (request.body ?? ""))) throw fail("Enter a title (up to 250 characters) and body (up to 16000 characters), without NUL bytes.", "invalid");
        const state = repo ? await ghState(cwd, signal) : "missing";
        // Signed out is its own code: whoever asked shows the sign-in, not advice to run one.
        if (state === "signed-out") throw fail("GitHub isn't signed in.", "sign_in");
        if (!repo || state !== "ready") throw fail("Pull requests need the GitHub CLI, and a remote on github.com.", "gh");
        if (request.base === info.target) throw fail("The pull request base must differ from the pushed branch.", "invalid");
        existing = await prView(cwd, repo, info.target, signal);
    }
    // Recheck after network discovery, before the external effect. Explicit refspec,
    // no configured mirror, tags, forced update, submodule push or push options.
    const remoteRef = await git(cwd, ["ls-remote", "--", info.url, `refs/heads/${info.target}`], signal, true);
    if ((await local(cwd, signal)).fingerprint !== info.fingerprint) throw fail("The branch or destination changed. Reopen the dialog.", "stale");
    const needsPush = !info.hasUpstream || remoteRef.split("\t")[0] !== info.sha;
    const result = needsPush ? await pushTo(cwd, info, signal) : { code: 0, out: "", err: "" };
    // Behind the remote (git's "non-fast-forward", "fetch first"): what to do about it, over git's own words. Its own
    // code: the dialog shows the first line as its error and git's words below it, as git printed them.
    if (result.code) throw fail(`${/non-fast-forward|\(fetch first\)/i.test(result.out + result.err) ? "The remote has commits this branch doesn't. Pull, then push again." : "Push failed."}\n${result.err}${result.out}`, "push_failed");
    if (!info.hasUpstream) {
        // A SHA source cannot set upstream via push -u. Name the reviewed local
        // branch explicitly, even if another client checked out/moved HEAD.
        try {
            await git(cwd, ["config", "--local", "--replace-all", `branch.${info.branch}.remote`, info.remote], signal);
            await git(cwd, ["config", "--local", "--replace-all", `branch.${info.branch}.merge`, `refs/heads/${info.target}`], signal);
        } catch (e) {
            throw fail(`Branch pushed, but its upstream could not be set. Configure the upstream in a terminal. ${e instanceof Error ? e.message : String(e)}`);
        }
    }
    if (request.action === "push") return { pr: await gitPrState(cwd, signal, info.branch).catch(() => undefined) };
    if (existing?.state === "open" || existing?.state === "draft") return { pr: await prView(cwd, repo!, info.target, signal).catch(() => existing) };
    const created = await run(cwd, ["gh", "pr", "create", "--repo", `https://github.com/${repo}`, "--head", info.target, "--base", request.base!, "--title", clean(request.title!, 250), "--body", clean(request.body ?? "", 16000), ...(request.draft ? ["--draft"] : [])], true, signal);
    if (created.code) {
        const existing = await prView(cwd, repo!, info.target, signal).catch(() => undefined);
        if (existing?.state === "open" || existing?.state === "draft") return { pr: existing };
        throw fail(`Pushed, but couldn't open the pull request.\n${created.err}${created.out}`, "pr_failed");
    }
    // Made now: the others above were there already (opened since the dialog read the branch, say).
    return { pr: await prView(cwd, repo!, info.target, signal), created: true };
}
