// GitHub's API through the person's own `gh`, with publishing's rules (src/git/publish.ts runGh): their sign-in, no prompts,
// the folder's network trust checked, run away from the repository. What's sent goes over standard input.
import { redact } from "../util/redact";
import { runGh } from "../git/publish";
import { githubRemote, needGh } from "../git/pr";
import { gitReason } from "../git/sync";
import { RpcError } from "../util/rpc-error";

/** Reaches GitHub; tests swap in a stand-in. */
export const githubDeps = { gh: runGh, repo: async (cwd: string) => (await githubRemote(cwd)).repo, ready: needGh };

export type GhErrorCode = "gh" | "sign_in" | "gh_missing" | "not_github" | "not_found" | "forbidden" | "stale" | "rate" | "offline" | "invalid" | "refused";
export const ghFail = (message: string, code: GhErrorCode = "gh") => new RpcError(redact(message).slice(0, 600), code);

/** GitHub's own words for a failure: a GraphQL error's message, or a REST answer's with what it says of each field. */
function said(out: string): { message?: string; type?: string } {
    try {
        const v = JSON.parse(out);
        const e = Array.isArray(v?.errors) ? v.errors[0] : undefined;
        const detail = typeof e === "string" ? e : typeof e?.message === "string" ? e.message : undefined;
        const message = typeof v?.message === "string" ? v.message : undefined;
        // "Validation Failed" and "Unprocessable Entity" say nothing: the field's own message does.
        return { message: detail && (!message || /^(Validation Failed|Unprocessable Entity)/i.test(message)) ? detail : (message ?? detail), type: typeof e?.type === "string" ? e.type : undefined };
    } catch {
        return {};
    }
}

/** What went wrong, with the code the app acts on. */
export function ghError(r: { out: string; err: string }): RpcError {
    const { message, type } = said(r.out);
    const text = (message ?? gitReason(r.err + r.out)) || "GitHub didn't answer.";
    const all = `${r.err}\n${text}`;
    if (/rate limit|abuse detection|HTTP 429/i.test(all)) return ghFail("GitHub's request limit is reached. Try again in a few minutes.", "rate");
    if (/gh auth login|HTTP 401|bad credentials/i.test(all)) return ghFail("GitHub isn't signed in.", "sign_in");
    // The last is gh's for any request that got no whole answer (cut off, reset, timed out).
    if (/error connecting to|could not resolve host|no such host|dial tcp|network is unreachable|i\/o timeout|^(Get|Post|Put|Patch|Delete) "https?:\/\/[^"\s]+": /im.test(all)) return ghFail("Can't reach GitHub.", "offline");
    if (type === "NOT_FOUND" || /HTTP 404|Could not resolve to an? /i.test(all)) return ghFail("GitHub doesn't have it, or your account can't see it.", "not_found");
    if (/head (sha|branch) (was|didn't)|expected_?head_?(oid|sha)|Head branch was modified|HTTP 409/i.test(all)) return ghFail("New commits were pushed since you looked. Check them, then try again.", "stale");
    if (type === "FORBIDDEN" || /HTTP 403|must have (push|admin|write)|Resource not accessible|not have permission/i.test(all)) return ghFail(message ?? "Your GitHub account can't do that here.", "forbidden");
    return ghFail(text, /HTTP 4(05|22)/.test(r.err) ? "refused" : "gh");
}

export interface Github {
    cwd: string;
    /** "owner/name" */
    repo: string;
    owner: string;
    name: string;
    /** Its data. A field GitHub refused comes as null, unless `strict`. */
    query<T = any>(query: string, variables?: Record<string, unknown>, strict?: boolean): Promise<T>;
    /** A REST call under repos/{repo}/. */
    rest<T = any>(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T>;
    run(args: string[]): Promise<{ out: string; err: string; code: number }>;
}

/** Folders whose sign-in was checked lately: a screen's calls come in a row, and it's a request to GitHub each time. */
const checked = new Map<string, { at: number; ready: boolean }>();
const CHECKED_MS = 60_000;

/**
 * The folder's repository on GitHub, or why not (codes not_github, needs_trust, sign_in, gh_missing). `straight`: without
 * asking first whether gh is signed in, a request to GitHub of its own (0.4 s): the first call says so just as well.
 */
export async function github(cwd: string, signal?: AbortSignal, straight = false): Promise<Github> {
    // Looked up each time (some 20 ms, no network): a switch to a branch of another remote makes it another repository.
    const repo = await githubDeps.repo(cwd);
    let hit = checked.get(cwd);
    if (!hit || Date.now() - hit.at > CHECKED_MS) checked.set(cwd, (hit = { at: Date.now(), ready: false }));
    const here = hit;
    if (!here.ready && !straight) {
        await githubDeps.ready(cwd);
        here.ready = true;
    }
    const [owner, name] = repo.split("/") as [string, string];
    const call = async (args: string[], input?: string) => {
        const r = await githubDeps.gh(cwd, args, signal, input).catch(async (e) => {
            // It couldn't be started: said as what's missing, with the way to get it.
            if (e instanceof RpcError && e.code === "unavailable") await githubDeps.ready(cwd);
            throw e;
        });
        if (!r.code) here.ready = true;
        else if (ghError(r).code === "sign_in") checked.delete(cwd);
        return r;
    };
    const parse = (out: string) => {
        if (!out.trim()) return undefined;
        try { return JSON.parse(out); } catch { throw ghFail("Couldn't read GitHub's answer. Try again."); }
    };
    return {
        cwd, repo, owner, name,
        run: (args) => call(args),
        async query(query, variables = {}, strict = false) {
            const r = await call(["api", "graphql", "--input", "-"], JSON.stringify({ query, variables: { owner, name, ...variables } }));
            // gh fails on any GraphQL error, with the answer still on its output: a part GitHub kept back (a rule only an
            // admin reads) isn't the whole question's failure.
            if (r.code && (strict || !r.out.trim().startsWith("{"))) throw ghError(r);
            const v = parse(r.out);
            const missing = !v?.data || Object.values(v.data).some((x) => x === null);
            if (v?.errors?.length && (strict || missing)) throw ghError(r);
            if (!v?.data) throw ghError(r);
            return v.data;
        },
        async rest(method, path, body) {
            const r = await call(["api", "--hostname", "github.com", "--method", method, `repos/${repo}/${path}`, ...(body === undefined ? [] : ["--input", "-"])], body === undefined ? undefined : JSON.stringify(body));
            if (r.code) throw ghError(r);
            return parse(r.out);
        },
    };
}

/** For tests, and after a sign-in: check again. */
export const forgetGithub = () => checked.clear();
