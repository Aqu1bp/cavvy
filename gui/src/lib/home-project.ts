// A folder and the project it belongs to: a worktree isn't a project of its own.

import type { ProjectInfo } from "@shared/protocol";
import { basename, tildify } from "./format";
import type { UsualStart } from "./start-rows";

/** Where Cavvy, like Claude Code, keeps a repository's worktrees. */
const OWN = /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+$/;

/** `project`: as the folder's server says it (ProjectInfo); not heard yet, or an older server, by where the folder is. */
export const projectFolder = (path: string, project?: string) => project ?? path.replace(OWN, "");

/** What stands in a project's place for sessions without one (ProjectInfo.none), as their server names it too. */
export const NO_PROJECT = "No project";
/** What the button that starts a session in `project` (its name) says. */
export const newSessionIn = (project: string) => `New session ${project === NO_PROJECT ? "without a project" : `in ${project}`}`;

/** The projects in a recent list ("No project" isn't one), each once, where its last used folder was. `where`: the folder it's in, when another has its name. */
export function recentProjects(list: readonly ProjectInfo[], home?: string): { path: string; name: string; where?: string }[] {
    const all = [...new Set(list.filter((p) => !p.none).map((p) => projectFolder(p.path, p.project)))].map((path) => ({ path, name: basename(path) }));
    return all.map((p) => (all.some((o) => o !== p && o.name === p.name) ? { ...p, where: parentOf(p.path, home) } : p));
}

/** The folder a path is in, as shown: "~/code" for "~/code/app". */
const parentOf = (path: string, home?: string) => tildify(path.replace(/[\\/][^\\/]*$/, "") || "/", home);

/** A branch's full name (refs/heads/…, refs/remotes/…) as people say it: "feature", "origin/feature". */
export const branchName = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, "");

/** The remote branch the server offered for a fresh worktree. Without one it uses the folder's commit. */
export const worktreeRemote = (from?: string) => from ? `refs/remotes/${from}` : undefined;

/** Default row in Starts from. Only the desktop has already listed worktrees to name a detached checkout. */
export function usualStart(from?: string, branch?: string, detached?: () => string): UsualStart {
    if (from) return { name: from, note: "Default", is: worktreeRemote(from) };
    if (branch) return { name: branch, note: "Current branch", is: `refs/heads/${branch}` };
    return detached ? { name: detached(), note: "Current commit" } : { name: "Current commit", note: "" };
}
