// Running `gh` for src/github: the user's own sign-in, never a token of Cavvy's, no prompts, and run away from the
// folder (an empty folder of its own as its working directory, with the repository always named): what gh does can't
// depend on the folder's files or Git settings, so reading GitHub needs no folder trust. Failures come back as a
// GhError whose code says what the window offers (docs/pull-requests.md, "Failures").

import { mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { delimiter, isAbsolute, join } from "path";
import { childEnv } from "../util/env";
import { redact } from "../util/redact";
import type { GhError, GhErrorCode, GhRate } from "./types";

export type GhResult = { out: string; err: string; code: number };
/** Runs gh with `args`; `stdin`: what it reads (a request's JSON body). Tests pass a fake. */
export type GhRun = (cwd: string, args: string[], signal?: AbortSignal, stdin?: string) => Promise<GhResult>;

/**
 * `commandMs`: any gh call's limit, a write's. `readMs`: a read's, which is tried once more, as a new process, with
 * twice as long: a connection that stalls (seen: a read hung 30 s, then worked at once when asked again) fails fast
 * and is replaced. The slowest reads measured took 4.3 s (a list of 50) and 2.8 s (a job's log).
 */
export const ghTiming = { commandMs: 60_000, readMs: 15_000, killGraceMs: 1000 };

const MADE = Symbol("ghError");

export function ghError(code: GhErrorCode, message: string, extra: { retryAt?: number; url?: string } = {}): GhError {
    const e = new Error(message) as GhError;
    (e as unknown as Record<symbol, boolean>)[MADE] = true;
    e.code = code;
    if (extra.retryAt) e.retryAt = extra.retryAt;
    if (extra.url) e.url = extra.url;
    return e;
}
/** One of Cavvy's own GitHub failures (made by ghError): not any error that happens to carry a code. */
export const isGhError = (e: unknown): e is GhError => e instanceof Error && (e as unknown as Record<symbol, boolean>)[MADE] === true;

let away: string | undefined;
/** The empty folder gh runs in: made once per process. */
function awayDir(): string {
    if (!away) {
        const dir = mkdtempSync(join(tmpdir(), "cavvy-gh-"));
        away = dir;
        process.once("exit", () => rmSync(dir, { recursive: true, force: true }));
    }
    return away;
}

/** gh as runGh runs it (src/server/git-publish.ts): inherited credentials only, no prompts, no repository from the environment. */
export const runGhAway: GhRun = async (_cwd, args, signal, stdin) => {
    if (signal?.aborted) throw ghError("network", "Cancelled.");
    const env = childEnv({});
    for (const key of ["GH_REPO", "GH_HOST", "GIT_DIR", "GIT_WORK_TREE", "GH_PAGER", "PAGER"]) delete env[key];
    if (env.PATH) env.PATH = env.PATH.split(delimiter).filter(isAbsolute).join(delimiter);
    Object.assign(env, { GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", GH_SPINNER_DISABLED: "1", NO_COLOR: "1", CLICOLOR: "0" });
    for (const key of ["GH_TOKEN", "GITHUB_TOKEN"]) if (process.env[key]) env[key] = process.env[key]!;
    const cwd = awayDir();
    const gh = Bun.which("gh", { PATH: env.PATH ?? "", cwd });
    if (!gh) throw ghError("gh_missing", "GitHub needs the GitHub CLI.");
    let proc;
    try {
        proc = Bun.spawn([gh, ...args], { cwd, env, detached: true, stdin: stdin === undefined ? "ignore" : new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe" });
    } catch {
        throw ghError("gh_missing", "GitHub needs the GitHub CLI.");
    }
    let stopping: Promise<void> | undefined;
    const kill = (s: "SIGTERM" | "SIGKILL") => {
        try {
            process.kill(-proc.pid, s);
        } catch {
            // gone already
        }
    };
    const stop = () => {
        if (stopping) return;
        kill("SIGTERM");
        stopping = new Promise((resolve) => setTimeout(() => (kill("SIGKILL"), resolve()), ghTiming.killGraceMs));
    };
    const timer = setTimeout(stop, ghTiming.commandMs);
    signal?.addEventListener("abort", stop, { once: true });
    try {
        const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
        if (stopping) throw ghError("network", signal?.aborted ? "Cancelled." : "GitHub took too long to answer.");
        return { out, err, code };
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
    }
};

/** Text from gh or GitHub, safe to show: no secrets, no credentials in URLs, one paragraph at most. */
export function cleanText(s: string, max = 500): string {
    return redact(s.replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[credentials]@"))
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max);
}

const NETWORK = /dial tcp|could not resolve host|no such host|connection refused|connection reset|network is unreachable|i\/o timeout|TLS handshake|error connecting to api\.github\.com|EOF$|context deadline exceeded|temporary failure in name resolution/i;

/**
 * What a failed gh call (its stderr and stdout, and GraphQL's errors when it answered some) means. `notFound`:
 * the message for "no such pull request or issue".
 */
export function classify(text: string, o: { notFound?: string; types?: string[] } = {}): GhError {
    const t = cleanText(text, 2000);
    const types = o.types ?? [];
    const sso = /(?:SAML|single sign-on)[^]*?(https:\/\/github\.com\/(?:orgs\/[^\s/]+\/)?(?:sso|enterprises\/[^\s/]+\/sso)[^\s"']*)/i.exec(text);
    if (sso || /SAML enforcement|organization SAML/i.test(t)) {
        const org = /organization[ :]+'?([A-Za-z0-9-]+)'?/i.exec(t)?.[1];
        return ghError("sso", org ? `Authorize this sign-in for ${org}.` : "Authorize this sign-in for the organization.", { url: sso?.[1] });
    }
    // gh couldn't read its token (asked without one, GitHub limits by address and says to sign in).
    if (/Authenticated requests get a higher rate limit/i.test(t)) return ghError("sign_in", "GitHub isn't signed in.");
    if (types.includes("RATE_LIMITED") || /rate limit|secondary rate|abuse detection|HTTP 429/i.test(t)) return ghError("rate_limited", "GitHub's limit is used up for now.");
    if (/gh auth login|not logged in|HTTP 401|bad credentials|requires authentication|authentication required/i.test(t)) return ghError("sign_in", "GitHub isn't signed in.");
    if (types.includes("NOT_FOUND") || /Could not resolve to an? (PullRequest|Repository|Issue|Node|User|Label)|HTTP 404|Not Found/i.test(t)) return ghError("not_found", o.notFound ?? "Not found, or this account can't see it.");
    if (NETWORK.test(t)) return ghError("network", "Couldn't reach GitHub.");
    if (/head (?:branch )?was modified|Head sha .* (?:wasn't|was not)|expected head|expectedHeadOid|is not the current head/i.test(t)) return ghError("stale", "New commits arrived. Review them before merging.");
    if (/(?:Line|Path|Start line) could not be resolved/i.test(t)) return ghError("invalid", "GitHub takes comments only on lines in its diff.");
    if (/one pending review/i.test(t)) return ghError("conflict", "You have a review in progress. Add this to it, or submit it first.");
    if (/merge conflict|not mergeable|conflicts? with the base|merge commit cannot be cleanly created/i.test(t)) return ghError("conflict", reason(t) || "It conflicts with its base.");
    if (/not allowed|isn't allowed|is not enabled|not enabled for this repository|Auto merge is not allowed|protected branch|disabled for this repository/i.test(t)) {
        return ghError(/protected branch|required status|review is required|approving review/i.test(t) ? "conflict" : "not_allowed", reason(t) || "The repository doesn't allow that.");
    }
    if (types.includes("FORBIDDEN") || /HTTP 403|Resource not accessible|must have (?:admin|push|write)|does not have (?:the )?(?:correct )?permission|permission to|FORBIDDEN/i.test(t)) return ghError("no_access", reason(t) || "This account can't change that.");
    if (/HTTP 422|Validation Failed|UNPROCESSABLE|INVALID|Invalid search|cannot be searched/i.test(t) || types.some((x) => x === "UNPROCESSABLE" || x === "INVALID_ARGUMENT")) return ghError("invalid", reason(t) || "GitHub refused the request.");
    return ghError("gh", reason(t) || "GitHub didn't say what went wrong.");
}

/** GitHub's own words, without gh's wrapping ("gh: ", "GraphQL: … (path)", "(HTTP 422)"). */
function reason(t: string): string {
    return t
        .replace(/^gh:\s*/i, "")
        .replace(/^GraphQL:\s*/i, "")
        .replace(/\s*\((?:[a-zA-Z0-9_.]+)\)\s*$/g, "")
        .replace(/\s*\(HTTP \d{3}\)\s*/g, " ")
        .trim()
        .slice(0, 400);
}

/** A rate limit as read: what's left and when it refills. */
export function rateOf(v: any): GhRate | undefined {
    if (typeof v?.remaining !== "number") return undefined;
    const resetAt = Date.parse(v.resetAt ?? "");
    return { remaining: v.remaining, ...(Number.isFinite(resetAt) ? { resetAt } : {}) };
}

export interface GhClient {
    /** One GraphQL request: its `data`. Throws a GhError; partial data with errors only under `tolerate` paths is kept. */
    graphql<T = any>(query: string, variables: Record<string, unknown>, o?: { signal?: AbortSignal; notFound?: string; tolerate?: (path: string, type: string) => boolean }): Promise<T>;
    /** One REST request (gh api): its parsed JSON, or the text with `raw`. */
    rest<T = any>(method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE", path: string, o?: { body?: unknown; signal?: AbortSignal; raw?: boolean; accept?: string; notFound?: string }): Promise<T>;
    /** The last rate limit any request read. */
    rate(): GhRate | undefined;
}

/** A GitHub client for one folder (gh runs away from it, but on its machine). */
export function ghClient(run: GhRun, cwd: string, onRate?: (r: GhRate) => void): GhClient {
    let last: GhRate | undefined;
    const noteRate = (r: GhRate | undefined) => {
        if (!r) return;
        last = r;
        onRate?.(r);
    };
    /** One call, held to its limit; a read that runs out is asked once more. */
    const timed = async (args: string[], read: boolean, signal: AbortSignal | undefined, stdin?: string): Promise<GhResult> => {
        const limits = read ? [ghTiming.readMs, 2 * ghTiming.readMs] : [ghTiming.commandMs];
        for (let i = 0; ; i++) {
            const limit = new AbortController();
            const timer = setTimeout(() => limit.abort(), limits[i]);
            try {
                return await run(cwd, args, signal ? AbortSignal.any([signal, limit.signal]) : limit.signal, stdin);
            } catch (e) {
                if (!limit.signal.aborted || signal?.aborted) throw e;
                if (i === limits.length - 1) throw ghError("network", "GitHub took too long to answer.");
            } finally {
                clearTimeout(timer);
            }
        }
    };
    const withRetry = async (e: GhError, signal?: AbortSignal): Promise<GhError> => {
        if (e.code !== "rate_limited" || e.retryAt) return e;
        // When it refills: REST's rate_limit doesn't count against it.
        try {
            const r = await timed(["api", "rate_limit"], true, signal);
            const v = JSON.parse(r.out);
            const reset = [v?.resources?.graphql, v?.resources?.core].filter((x) => x?.remaining === 0).map((x) => Number(x.reset) * 1000)[0];
            if (reset) e.retryAt = reset;
        } catch {
            // unknown: the window says "later"
        }
        e.retryAt ??= Date.now() + 60_000;
        return e;
    };
    return {
        rate: () => last,
        async graphql(query, variables, o = {}) {
            const r = await timed(["api", "graphql", "--input", "-"], /^\s*(?:query\b|\{)/.test(query), o.signal, JSON.stringify({ query, variables }));
            let body: any;
            try {
                body = r.out.trim() ? JSON.parse(r.out) : undefined;
            } catch {
                body = undefined;
            }
            const errors: any[] = Array.isArray(body?.errors) ? body.errors : [];
            noteRate(rateOf(body?.data?.rateLimit));
            if (body?.data && (!errors.length || errors.every((x) => o.tolerate?.(Array.isArray(x?.path) ? x.path.join(".") : "", String(x?.type ?? "")) === true))) return body.data;
            if (errors.length) {
                const text = errors.map((x) => String(x?.message ?? "")).join("; ");
                throw await withRetry(classify(text, { notFound: o.notFound, types: errors.map((x) => String(x?.type ?? "")) }), o.signal);
            }
            if (r.code || !body) throw await withRetry(classify(`${r.err}\n${r.out}`, { notFound: o.notFound }), o.signal);
            throw ghError("gh", "GitHub's answer couldn't be read. Try again.");
        },
        async rest(method, path, o = {}) {
            const args = ["api", "--method", method, path, "-H", `Accept: ${o.accept ?? "application/vnd.github+json"}`];
            if (o.raw) args.push("--allow-escape-sequences");
            if (o.body !== undefined) args.push("--input", "-");
            const r = await timed(args, method === "GET", o.signal, o.body !== undefined ? JSON.stringify(o.body) : undefined);
            if (r.code) {
                // gh prints REST's JSON error on stdout: its message is GitHub's reason.
                let said = `${r.err}\n${r.out}`;
                try {
                    const v = JSON.parse(r.out);
                    if (v?.message) said = `${v.message}${Array.isArray(v.errors) ? ` ${v.errors.map((x: any) => x?.message ?? x?.code ?? "").join(" ")}` : ""} ${r.err}`;
                } catch {
                    // not JSON
                }
                throw await withRetry(classify(said, { notFound: o.notFound }), o.signal);
            }
            if (o.raw) return r.out as any;
            if (!r.out.trim()) return undefined as any;
            try {
                return JSON.parse(r.out);
            } catch {
                throw ghError("gh", "GitHub's answer couldn't be read. Try again.");
            }
        },
    };
}
