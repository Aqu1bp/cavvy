// The account Codex is signed in to, and where its plan stands.

import { homedir } from "os";
import { parseCodexRateLimits } from "./limits";
import type { PlanLimits } from "../server/protocol/accounts";
import { Rpc, withTimeout, CodexAnswerError, connect } from "./codex-rpc";
import { cliStatusString } from "./cli";

export interface CodexAccount {
    /** chatgpt (a ChatGPT plan), apiKey, amazonBedrock; undefined when signed out. */
    type?: string;
    email?: string;
    planType?: string;
    /** Codex needs a sign-in for its configured model provider. */
    requiresAuth: boolean;
}

function parseAccount(r: any): CodexAccount {
    const a = r?.account;
    return { type: cliStatusString(a?.type), email: cliStatusString(a?.email), planType: cliStatusString(a?.planType), requiresAuth: r?.requiresOpenaiAuth === true };
}

/** The same for what's shown of an account: a reply that says neither who's signed in nor whether anyone has to be isn't taken for a sign-in. */
function shownAccount(r: any): CodexAccount {
    const account = parseAccount(r);
    if (!account.type && typeof r?.requiresOpenaiAuth !== "boolean") throw new Error("Codex didn't say how it's signed in");
    return account;
}

/**
 * The turn needs just the billing method and whether a sign-in is required. On 0.177.4, in four fresh app-servers
 * getAuthStatus took 2–3 ms and account/read 1.2–1.5 s. Check every turn, including after a change of sign-in.
 * Older or unfamiliar replies go through account/read, as do the settings and plan displays that need the details.
 */
export async function turnAccount(rpc: Rpc, signal?: AbortSignal): Promise<CodexAccount> {
    try {
        const status = await withTimeout(rpc.request("getAuthStatus", { includeToken: false, refreshToken: false }, signal), 20_000, "Codex didn't answer getAuthStatus");
        const type = status?.authMethod;
        if (typeof status?.requiresOpenaiAuth === "boolean" && (type === "chatgpt" || type === "apiKey" || type === null)) {
            return { type: type ?? undefined, requiresAuth: status.requiresOpenaiAuth };
        }
    } catch (e) {
        if (!(e instanceof CodexAnswerError) || (e.code !== -32601 && !/unknown method|method not found/i.test(e.message))) throw e;
    }
    return parseAccount(await withTimeout(rpc.request("account/read", {}, signal), 20_000, "Codex didn't answer account/read"));
}

export function describeCodexAuth(a: CodexAccount): string {
    if (a.type === "chatgpt") return `signed in with ChatGPT${a.planType ? ` (${a.planType} plan)` : ""}`;
    if (a.type === "apiKey") return "signed in with an API key (usage is billed to that key, not a plan)";
    if (a.type) return `signed in (${a.type})`;
    return a.requiresAuth ? "not signed in" : "using a model provider that needs no sign-in";
}

/** How Codex is signed in (account/read), from Codex itself. */
export async function codexAccount(providerId = "codex", signal?: AbortSignal, accountId?: string): Promise<CodexAccount> {
    const rpc = await connect(providerId, homedir(), signal, accountId);
    const kill = () => void rpc.proc.kill();
    signal?.addEventListener("abort", kill, { once: true });
    try {
        return shownAccount(await withTimeout(rpc.request("account/read", {}), 20_000, "Codex didn't answer account/read"));
    } finally {
        signal?.removeEventListener("abort", kill);
        void rpc.proc.kill();
    }
}

/** The live app-servers (codex-live.ts), by connection: status reads go to one of the account's when there is one. */
export const liveCodexRpcs = new Map<object, { accountId: string; rpc: Rpc }>();

/**
 * How Codex is signed in and, on a ChatGPT plan, where its limits stand
 * (account/read, then account/rateLimits/read), without a turn: asked of the
 * account's live app-server when a session has one (limits come with turns only,
 * so between them they're read), else of one started for it and stopped once
 * it has answered. An API key has no plan limits.
 */
export async function codexPlan(providerId = "codex", signal?: AbortSignal, accountId = "default"): Promise<{ account: CodexAccount; limits?: PlanLimits }> {
    const live = [...liveCodexRpcs.values()].find((l) => l.accountId === accountId && !l.rpc.closed)?.rpc;
    if (live) {
        try {
            return await planOf(live, accountId);
        } catch {
            // Gone meanwhile: ask one of its own.
        }
    }
    const rpc = await connect(providerId, homedir(), signal, accountId);
    const kill = () => void rpc.proc.kill();
    signal?.addEventListener("abort", kill, { once: true });
    try {
        return await planOf(rpc, accountId);
    } finally {
        signal?.removeEventListener("abort", kill);
        void rpc.proc.kill();
    }
}

export async function planOf(rpc: Rpc, accountId: string): Promise<{ account: CodexAccount; limits?: PlanLimits }> {
    const account = shownAccount(await withTimeout(rpc.request("account/read", {}), 20_000, "Codex didn't answer account/read"));
    if (account.type !== "chatgpt") return { account };
    const at = Date.now();
    // An older CLI may have no read; its limits then come with its turns.
    const report = await withTimeout(rpc.request("account/rateLimits/read", { excludeResetCreditDetails: true }), 10_000, "Codex did not report plan limits").catch(() => undefined);
    return { account, limits: parseCodexRateLimits(report, { at, accountId })?.limits };
}

export type LimitOrdering = { revision: number; reads: number; acceptedRead: number };
