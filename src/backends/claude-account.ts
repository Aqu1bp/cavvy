// Claude Code's own account status and plan usage.

import { tmpdir } from "os";
import { ProviderError } from "../providers/types";
import type { PlanLimits } from "../server/protocol";
import { parseClaudeUsage } from "./limits";
import { accountEnv } from "../providers/accounts";
import { cliEnv } from "../providers/agent-env";
import { CLAUDE_CLI, cliMessage, cliStatusString, requireCli, runCli } from "./cli";
import { claudeVersionAtLeast } from "./claude-protocol";

export interface ClaudeStatus {
    loggedIn: boolean;
    /** oauth_token (a Claude plan), api_key, or how else Claude Code authenticates. */
    authMethod?: string;
    apiProvider?: string;
    email?: string;
    subscriptionType?: string;
    /** True when status was inferred from non-zero text output rather than a definitive structured response. */
    unconfirmed?: boolean;
}

/**
 * The plan's name from Claude Code's two words for it: `subscriptionType` still says "max" for both of the plans
 * that were Max, and `planTier` tells them apart ("max_20x": the one now called Ultra). Seen on 2.1.325.
 */
export function claudePlan(subscriptionType: string | undefined, planTier: string | undefined): string | undefined {
    return subscriptionType === "max" && planTier === "max_20x" ? "ultra" : subscriptionType;
}

/** `claude auth status --json`: Claude Code's own report of its sign-in. */
export async function claudeStatus(providerId = "claude-code", signal?: AbortSignal, accountId?: string): Promise<ClaudeStatus> {
    const bin = requireCli(providerId, CLAUDE_CLI);
    const r = await runCli(bin, ["auth", "status", "--json"], { signal, timeoutMs: 20_000, env: cliEnv(providerId, accountId) });
    // Stopped before it finished: it didn't say, whatever it had written.
    if (r.stopped) throw new ProviderError(`claude auth status didn't answer (${r.stopped === "timeout" ? "out of time" : "cancelled"})`);
    let j: Record<string, unknown> | undefined;
    try {
        j = JSON.parse(r.stdout);
    } catch {
        // older versions print text
    }

    if (!j || typeof j !== "object") {
        if (/not (logged|signed) in/i.test(r.stdout || r.stderr)) return { loggedIn: false, ...(r.code !== 0 ? { unconfirmed: true } : {}) };
        if (r.code !== 0) throw new ProviderError(`claude auth status failed: ${cliMessage(r.stderr || r.stdout) || `exit ${r.code}`}`);
        return { loggedIn: !/not (logged|signed) in/i.test(r.stdout) };
    }

    const str = (k: string) => cliStatusString(j![k]);
    if (typeof j.loggedIn !== "boolean") throw new ProviderError("claude auth status returned an unexpected response");
    return { loggedIn: j.loggedIn, authMethod: str("authMethod"), apiProvider: str("apiProvider"), email: str("email"), subscriptionType: claudePlan(str("subscriptionType"), str("planTier")) };
}

export function describeClaudeAuth(s: ClaudeStatus): string {
    if (!s.loggedIn) return "not signed in";
    const via = s.apiProvider && s.apiProvider !== "firstParty" ? ` via ${s.apiProvider}` : "";
    if (s.authMethod === "api_key") return `signed in with an API key${via} (usage is billed to that key, not a plan)`;
    if (s.authMethod === "oauth_token" || s.subscriptionType) return `signed in with your Claude account${s.subscriptionType ? ` (${s.subscriptionType})` : ""}${via}`;
    return `signed in${s.authMethod ? ` (${s.authMethod})` : ""}${via}`;
}

/**
 * Where an account's plan limits stand, without a turn: Claude Code answers `/usage` in print mode by itself, with
 * no model call (2.1.322: no turns, no cost; about 3.5 s and 360 MB on a 2-core Linux server). It's run with a
 * model that doesn't exist (USAGE_NO_MODEL): `/usage` doesn't need one, and a CLI that sent it to the model instead
 * would fail before any request (2.1.322 refuses an unknown model without an API call). Versions before 2.1.322
 * aren't asked. An account whose answer isn't `/usage`'s own (no `local_command`, a turn or a cost, a shape not
 * known) isn't asked again while Cavvy runs. Its own answer with an error, or with no limits in it (2.1.332 signed
 * out: a session's cost alone), says nothing this time, and is asked for again. MCP servers and hooks stay off for
 * it; times come in UTC. Undefined when it can't be read: `why` is told the reason, in a few words for the log.
 */
export async function claudeUsage(providerId = "claude-code", signal?: AbortSignal, accountId?: string, why?: (reason: string) => void): Promise<PlanLimits | undefined> {
    const bin = requireCli(providerId, CLAUDE_CLI);
    const refusal = `${bin}\0${accountId ?? "default"}`;
    if (usageRefused.has(refusal)) {
        why?.(USAGE_REFUSED);
        return undefined;
    }

    const env = accountEnv(providerId, accountId);
    const version = await runCli(bin, ["--version"], { signal, timeoutMs: 10_000, env });
    if (version.stopped) {
        if (version.stopped === "timeout") why?.("claude --version didn't answer in time");
        return undefined;
    }

    if (!claudeVersionAtLeast(/^\s*(\S+)/.exec(version.stdout)?.[1], 322)) {
        why?.("Claude Code is older than 2.1.322");
        return undefined;
    }

    // Stopped meanwhile (the account removed, the server stopping): /usage isn't started.
    if (signal?.aborted) return undefined;
    const at = Date.now();
    const r = await runCli(bin, ["-p", "/usage", "--model", USAGE_NO_MODEL, "--output-format", "json", "--no-session-persistence", "--strict-mcp-config", "--settings", JSON.stringify({ disableAllHooks: true })], { signal, timeoutMs: 30_000, cwd: tmpdir(), env: { ...env, TZ: "UTC" } });
    // Stopped (cancelled, out of time: its output may be cut short) or crashed: nothing was said either way.
    if (r.stopped || signal?.aborted || (r.code !== 0 && !r.stdout.trim())) {
        if (r.stopped === "timeout") why?.("/usage didn't answer in time");
        else if (!r.stopped && !signal?.aborted) why?.(`/usage exited with ${r.code}`);
        return undefined;
    }

    let j: unknown;
    try {
        j = JSON.parse(r.stdout);
    } catch {
        j = undefined;
    }

    const o = j && typeof j === "object" ? (j as Record<string, unknown>) : undefined;
    // Not /usage's own answer (sent to a model, or a shape not known): this account isn't asked again.
    if (!o || o.local_command !== "usage" || o.num_turns !== 0 || o.total_cost_usd !== 0 || typeof o.is_error !== "boolean" || (!o.is_error && typeof o.result !== "string")) {
        usageRefused.add(refusal);
        why?.(USAGE_REFUSED);
        return undefined;
    }

    // Its own, with an error: nothing was said this time.
    if (o.is_error) {
        why?.("/usage answered with an error");
        return undefined;
    }

    const limits = parseClaudeUsage(o.result, at, accountId ?? "default");
    if (!limits) why?.("/usage listed no limits");
    return limits;
}

/** The model `/usage` is run with: none by this name, so nothing can reach a model. */
export const USAGE_NO_MODEL = "cavvy-usage-no-model";

/** Claude Code binaries and accounts (bin \0 account) whose `/usage` wasn't answered locally. */
const usageRefused = new Set<string>();
const USAGE_REFUSED = "/usage wasn't answered by Claude Code itself, so it isn't asked again until Cavvy restarts";
