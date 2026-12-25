// The Pull requests screen (src/github).
import type { GhActed, GhAction, GhChoices, GhFiles, GhGuide, GhIssue, GhList, GhPull, GhView } from "../../github/types";

export type * from "../../github/types";

export interface GithubMethods {
    /**
     * GitHub (src/github): the pull requests and issues of `cwd`'s repository, through the person's own gh (codes
     * not_github, gh_missing, sign_in, needs_trust, offline, rate). `query`: GitHub's search words. `after`: GhList.next.
     */
    "github.list": { params: { cwd: string; sessionId?: string; kind: "pr" | "issue"; query: string; after?: string }; result: GhList };
    /** What was open when it was last looked at, without asking GitHub: to show until it answers. */
    "github.kept": { params: { cwd: string; sessionId?: string; kind: "pr" | "issue" }; result: { list?: GhList } };
    "github.pull": { params: { cwd: string; sessionId?: string; number: number }; result: GhPull };
    /** `count`: how many files it's known to change, so they're asked for side by side. */
    "github.files": { params: { cwd: string; sessionId?: string; number: number; count?: number }; result: GhFiles };
    "github.issue": { params: { cwd: string; sessionId?: string; number: number }; result: GhIssue };
    "github.choices": { params: { cwd: string; sessionId?: string }; result: GhChoices };
    /** The end of a failed GitHub Actions job's log. */
    "github.checkLog": { params: { cwd: string; sessionId?: string; job: string }; result: { text: string } };
    /** One thing done there as the person signed in; `number`: the pull request or issue. `repo`: the one on screen; refused when the folder's is another by now. */
    "github.act": { params: { cwd: string; sessionId?: string; repo?: string; number: number; action: GhAction }; result: GhActed };
    "github.createIssue": { params: { cwd: string; sessionId?: string; repo?: string; title: string; body?: string; labels?: string[]; assignees?: string[] }; result: { number: number; url: string } };
    /** The guide kept for a pull request, and whether one is being written. `write`: write it now (a model's one-off), and answer once it's there. */
    "github.guide": { params: { cwd: string; sessionId?: string; repo?: string; number: number; write?: boolean }; result: { guide?: GhGuide; writing?: boolean } };
    /** The views saved for the repository. `save`: keep one first; without a name, forget it. */
    "github.views": { params: { cwd: string; sessionId?: string; save?: Partial<GhView> & { id: string } }; result: GhView[] };
}
