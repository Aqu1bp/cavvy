// A folder and the project it belongs to: a worktree isn't a project of its own.

import type { ProjectInfo } from "@shared/protocol";
import { basename, tildify } from "@words/format";

/** Where Cavvy, like Claude Code, keeps a repository's worktrees. */
const OWN = /[\\/]\.claude[\\/]worktrees[\\/][^\\/]+$/;

/** `project`: as the folder's server says it (ProjectInfo); not heard yet, or an older server, by where the folder is. */
export const projectFolder = (path: string, project?: string) => project ?? path.replace(OWN, "");

/** The projects in a recent list, each once, where its last used folder was. `where`: the folder it's in, when another has its name. */
export function recentProjects(list: readonly ProjectInfo[], home?: string): { path: string; name: string; where?: string }[] {
    const all = [...new Set(list.map((p) => projectFolder(p.path, p.project)))].map((path) => ({ path, name: basename(path) }));
    return all.map((p) => (all.some((o) => o !== p && o.name === p.name) ? { ...p, where: parentOf(p.path, home) } : p));
}

/** The folder a path is in, as shown: "~/code" for "~/code/app". */
const parentOf = (path: string, home?: string) => tildify(path.replace(/[\\/][^\\/]*$/, "") || "/", home);

/** A branch's full name (refs/heads/…, refs/remotes/…) as people say it: "feature", "origin/feature". */
export const branchName = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, "");
