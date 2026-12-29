// Agent backends: which program runs each one.

import { accountEnv } from "../providers/accounts";
import { cliEnv, loadAgentSecrets } from "../providers/agent-env";
import type { ProviderDef } from "../providers/registry";
import type { AgentBackendClient } from "./types";
import { ClaudeCodeBackend, claudeStatus, claudeUsage, describeClaudeAuth } from "./claude-code";
import { CodexBackend, codexAccount, codexPlan, describeCodexAuth, type CodexAccount } from "./codex";
import type { PlanLimits } from "../server/protocol";
import { findCli } from "./cli";
import { agentCli, baseCli } from "./defs";
import { AcpBackend, acpStatus } from "./acp/backend";
import { acpAgent } from "./acp/agents";

export function createBackend(def: ProviderDef): AgentBackendClient {
    switch (agentCli(def.id)?.protocol) {
        case "claude-stream-json":
            return new ClaudeCodeBackend(def);
        case "codex-app-server":
            return new CodexBackend(def);
        case "acp":
            return new AcpBackend(def);
        default:
            throw new Error(`No agent backend for ${def.id}`);
    }
}

export interface AgentCliStatus {
    installed: boolean;
    /** Where the CLI is. */
    path?: string;
    signedIn: boolean;
    /** How it's signed in, from the CLI itself. */
    description: string;
    /** Signed in with an API key: usage is billed to that, not a plan. */
    apiKey?: boolean;
    /** Usable without a sign-in, on its free models only (OpenCode with no credentials). */
    free?: boolean;
    /** Why it can't be used, when that isn't its sign-in (it didn't answer, or it can't run here): what to tell the user. */
    problem?: string;
    /** True when the status probe errored/failed rather than confirming signed-out state. */
    probeFailed?: boolean;
    /** CLI-reported identity and plan, for the settings UI only. */
    email?: string;
    plan?: string;
    /** The command that signs it in (the vendor's own flow). */
    signIn: string;
    /** The command that signs it out. */
    signOut: string;
    installHint: string;
}

/** The command behind a sign-in check, for the terminal's progress line. */
export function cliStatusCommand(id: string): string {
    const agent = agentCli(id)!;
    const bin = agent.cli.command;
    switch (agent.protocol) {
        case "claude-stream-json": return `${bin} auth status`;
        case "codex-app-server": return `${bin} app-server · account/read`;
        case "acp":
            if (!acpAgent(id).status) return `${bin} ${(agent.acpArgs ?? []).join(" ")} · initialize`;
            return baseCli(id) === "opencode" ? `${bin} auth list` : `${bin} models`;
    }
}

/**
 * Is the CLI installed, and is it signed in? Both answers come from the CLI
 * (claude auth status, codex app-server account/read); Cavvy reads no
 * credential files.
 */
export async function checkAgentCli(providerId: string, signal?: AbortSignal, accountId?: string): Promise<AgentCliStatus> {
    return (await checkCli(providerId, signal, accountId, false)).status;
}

/**
 * As checkAgentCli, and for Codex on a ChatGPT plan, where its limits stand
 * (from the same app-server). Claude Code's take a check of their own (checkPlanLimits).
 */
export async function checkAgentPlan(providerId: string, signal?: AbortSignal, accountId?: string): Promise<{ status: AgentCliStatus; limits?: PlanLimits }> {
    return checkCli(providerId, signal, accountId, true);
}

/**
 * Where an account's plan limits stand now, without a turn, from the CLI itself: Codex's account/rateLimits/read
 * (all of the account's limits: `full`), Claude Code's `/usage` (`statusUnsaid`), Antigravity's `/usage` (`full`). Undefined when the CLI has no such check, or
 * its answer couldn't be read (`why` is told the reason, where one is known).
 */
export async function checkPlanLimits(providerId: string, signal?: AbortSignal, accountId?: string, why?: (reason: string) => void): Promise<{ limits: PlanLimits; full: boolean; statusUnsaid?: boolean } | undefined> {
    switch (agentCli(providerId)?.protocol) {
        case "codex-app-server": {
            const limits = (await codexPlan(providerId, signal, accountId)).limits;
            return limits && { limits, full: true };
        }
        case "claude-stream-json": {
            // Its text doesn't say whether a window is at its limit.
            const limits = await claudeUsage(providerId, signal, accountId, why);
            return limits && { limits, full: false, statusUnsaid: true };
        }
        case "acp": {
            // Its default sign-in only (an ACP agent has no accounts of Cavvy's); every group's limits, each time.
            const own = acpAgent(providerId).planLimits;
            const bin = own && findCli(providerId, agentCli(providerId)!.cli);
            if (!own || !bin) return undefined;
            await loadAgentSecrets(providerId);
            const limits = await own(bin, signal, cliEnv(providerId), why);
            return limits && { limits: { ...limits, provider: providerId }, full: true };
        }
        default:
            return undefined;
    }
}

async function checkCli(providerId: string, signal: AbortSignal | undefined, accountId: string | undefined, limits: boolean): Promise<{ status: AgentCliStatus; limits?: PlanLimits }> {
    const def = agentCli(providerId);
    if (!def) throw new Error(`${providerId} isn't an agent CLI`);
    await loadAgentSecrets(providerId);
    // An ACP agent has its default sign-in only, and no plan limits to report.
    if (def.protocol === "acp") return { status: await acpStatus(providerId, signal) };
    accountEnv(providerId, accountId);
    const cli = def.cli;
    const base = { signIn: cli.signIn, signOut: cli.signOut, installHint: cli.install };
    const path = findCli(providerId, cli);
    if (!path) return { status: { ...base, installed: false, signedIn: false, description: "not installed" } };
    if (baseCli(providerId) === "codex") {
        const plan: { account: CodexAccount; limits?: PlanLimits } = limits ? await codexPlan(providerId, signal, accountId) : { account: await codexAccount(providerId, signal, accountId) };
        const a = plan.account;
        return { status: { ...base, installed: true, path, signedIn: Boolean(a.type) || !a.requiresAuth, description: describeCodexAuth(a), apiKey: a.type === "apiKey", email: a.email, plan: a.planType }, limits: plan.limits };
    }
    const s = await claudeStatus(providerId, signal, accountId);
    return { status: { ...base, installed: true, path, signedIn: s.loggedIn, ...(s.unconfirmed ? { probeFailed: true } : {}), description: describeClaudeAuth(s), apiKey: s.authMethod === "api_key", email: s.email, plan: s.subscriptionType } };
}

/** What a vendor's own sign-in is called, for messages. */
export function vendorOf(providerId: string): string {
    return agentCli(providerId)?.vendor ?? providerId;
}
