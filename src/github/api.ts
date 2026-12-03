// The real GitHubApi (src/github/types.ts): gh on this machine, as its signed-in user. Piece 1 of
// docs/pull-requests.md builds it; until then every call fails, and the other pieces pass a fake GitHubApi.

import type { GhError, GitHubApi } from "./types";

/** What githubApi() reaches the outside world with; tests swap in fakes. */
export interface GitHubApiDeps {
    /** Runs gh in `cwd` (runGh's rules: src/server/git-publish.ts). */
    gh?: (cwd: string, args: string[], signal?: AbortSignal) => Promise<{ out: string; err: string; code: number }>;
}

/** The process's GitHubApi. */
export function githubApi(_deps: GitHubApiDeps = {}): GitHubApi {
    const missing = (): never => {
        const e = new Error("GitHub support isn't built yet.") as GhError;
        e.code = "gh";
        throw e;
    };
    return new Proxy({} as GitHubApi, { get: () => async () => missing() });
}
