// Git for orchestrated work (orchestrator.ts, outpost.ts): what a folder holds, what an agent hands in, and commits
// taken to a server and back. A server has a repository of its own for each of the user's: what agents there start from
// is pushed to it over SSH, and what they hand in is fetched from it.

import { redact } from "../util/redact";
import type { ServerEntry } from "../servers/store";
import { prepareSsh, shQuote, sshCommandArgv } from "../servers/ssh";
import { runGitAsync, type GitRun } from "./worktrees";

const GIT_MS = 120_000;
/** A repository's first push to a server can be large, and the line slow. */
const MOVE_MS = 20 * 60_000;
export const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

export const why = (e: unknown) => redact(e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").trim().slice(0, 400);
export const git = (cwd: string, args: string[], ms = GIT_MS): Promise<GitRun> => runGitAsync(cwd, args, ms);

export async function head(cwd: string): Promise<string | undefined> {
    const r = await git(cwd, ["rev-parse", "--verify", "HEAD"]);
    return r.code === 0 ? r.stdout.trim() : undefined;
}

/** Files with changes that aren't committed; undefined when Git can't say. */
export async function uncommitted(cwd: string, untracked = true): Promise<string[] | undefined> {
    const r = await git(cwd, ["status", "--porcelain", `--untracked-files=${untracked ? "normal" : "no"}`]);
    return r.code === 0 ? r.stdout.split("\n").filter(Boolean).map((l) => l.slice(3)) : undefined;
}

export const some = (files: string[]) => `${files.slice(0, 8).join(", ")}${files.length > 8 ? ` and ${files.length - 8} more` : ""}`;
export const isIn = async (cwd: string, commit: string, of = "HEAD") => (await git(cwd, ["merge-base", "--is-ancestor", commit, of])).code === 0;

/** Lines added and removed between two commits. */
export async function lines(cwd: string, from: string, to: string): Promise<{ added?: number; removed?: number }> {
    const r = await git(cwd, ["diff", "--shortstat", "--no-ext-diff", from, to]).catch(() => undefined);
    if (r?.code !== 0) return {};
    const n = (what: string) => Number(r.stdout.match(new RegExp(`(\\d+) ${what}`))?.[1] ?? 0);
    return { added: n("insertion"), removed: n("deletion") };
}

/** The commit a worker hands in, or what it has to put right first. */
export async function handedIn(folder: string, base: string): Promise<{ commit: string } | { no: string }> {
    const dirty = await uncommitted(folder);
    if (!dirty) return { no: `Git can't read ${folder}. Put it right, then call this again.` };
    if (dirty.length) return { no: `Not handed in: these aren't committed: ${some(dirty)}. Commit what belongs to the task, remove or ignore the rest, then call this again.` };
    const commit = await head(folder);
    if (!commit || !(await isIn(folder, base, commit))) return { no: `Not handed in: HEAD in ${folder} doesn't contain ${base.slice(0, 12)}, which you started from. Put your commits on top of it, then call this again.` };
    return { commit };
}

/** Whether `folder` still is the commit that was checked. `late`: its author committed more, which is what's handed in now. */
export async function asChecked(folder: string, base: string, commit: string): Promise<"same" | { no: string } | { late: string }> {
    const at = await head(folder);
    const dirty = await uncommitted(folder, false);
    if (!at || !dirty) return { no: `Git can't read ${folder}. Put it right, then call this again.` };
    if (dirty.length) return { no: `Not noted: files in the folder were changed since they were handed in (${some(dirty)}). If your check changed them, undo that and look whether your verdict holds without it. Then call this again.` };
    if (at === commit) return "same";
    if (!(await isIn(folder, base, at))) return { no: `Not noted: HEAD is no longer ${commit.slice(0, 12)}, which was handed in. Put it back (git checkout --detach ${commit.slice(0, 12)}), then call this again.` };
    return { late: at };
}

/** Why the repository's commits alone aren't all of it, so agents on a server couldn't build it. */
export async function staysHere(folder: string): Promise<string | undefined> {
    if ((await git(folder, ["cat-file", "-e", "HEAD:.gitmodules"])).code === 0) return "The repository has submodules";
    // With --untracked none and a pathspec of its own: the files that say so, wherever they are.
    if ((await git(folder, ["grep", "-q", "filter=lfs", "HEAD", "--", ":(top,glob)**/.gitattributes"])).code === 0) return "The repository uses Git LFS";
    return undefined;
}

// ---------------------------------------------------------------------------
// To a server and back

/** SSH as Cavvy's other connections to the server are made. Git names a host of its own, which isn't used. */
async function over(e: ServerEntry) {
    const [bin, ...args] = sshCommandArgv(await prepareSsh(e), "");
    const command = [bin!, ...args.slice(0, -1)].map(shQuote).join(" ");
    return { GIT_SSH_COMMAND: `f() { shift; exec ${command} "$@"; }; f`, GIT_SSH_VARIANT: "simple" };
}
const at = (path: string) => `cavvy-server:${path}`;

/** Commits of `folder`'s repository, each under its ref in the server's. */
export async function push(folder: string, e: ServerEntry, path: string, refs: Record<string, string>) {
    const r = await runGitAsync(folder, [...NO_HOOKS, "push", "--quiet", "--force", "--no-verify", "--no-signed", "--recurse-submodules=no", at(path), ...Object.entries(refs).map(([ref, commit]) => `${commit}:${ref}`)], MOVE_MS, { env: await over(e) });
    if (r.code !== 0) throw new Error(`The code couldn't be sent to ${e.name}: ${why(r.stderr)}`);
}

/** A ref of the server's repository, kept here as `to`. */
export async function fetch(folder: string, e: ServerEntry, path: string, ref: string, to: string, commit: string) {
    const r = await runGitAsync(folder, [...NO_HOOKS, "fetch", "--quiet", "--force", "--no-tags", "--no-write-fetch-head", "--recurse-submodules=no", at(path), `${ref}:${to}`], MOVE_MS, { env: await over(e) });
    if (r.code !== 0) throw new Error(`The work couldn't be fetched from ${e.name}: ${why(r.stderr)}`);
    const got = await git(folder, ["rev-parse", "--verify", `${to}^{commit}`]);
    if (got.stdout.trim() !== commit) throw new Error(`${e.name} sent another commit than it said.`);
}

/** The refs the work's commits from servers were kept under here. */
export async function dropRefs(folder: string, under: string) {
    const r = await git(folder, ["for-each-ref", "--format=%(refname)", under]);
    for (const ref of r.stdout.split("\n").filter(Boolean)) await git(folder, ["update-ref", "-d", ref]);
}
