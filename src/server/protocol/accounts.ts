// Providers, their models and accounts, and where each plan stands.
import type { ModelSettingName } from "./app";
import type { EffortLevel } from "./common";
import type { SignInAction, SignInInteraction } from "./interactions";
import type { Billing } from "./session-list";

export interface ModelSummary {
    ref: string;
    provider: string;
    providerName?: string;
    id: string;
    name: string;
    /** For an alias ("default"): the model the CLI listed it as, on account `resolvedFor` (ModelInfo). */
    resolvedModel?: string;
    resolvedFor?: string;
    contextWindow?: number;
    maxOutput?: number;
    pricing?: { input: number; output: number; cacheRead?: number; cacheWrite?: number };
    pricingEstimated?: boolean;
    supportsImages?: boolean;
    supportsPdf?: boolean;
    supportsReasoning?: boolean;
    effortLevels?: EffortLevel[];
    /** The one it runs at when none is asked for, where its provider says (Codex). */
    defaultEffort?: EffortLevel;
    supportsFastMode?: boolean;
    deprecated?: boolean;
    /** Its provider was removed or turned off: it can't run until another model is picked. */
    unavailable?: true;
    /**
     * false: a message sent while it works can't join the running turn (its agent CLI takes none mid-turn), so it
     * waits for the turn's end, and nothing offers to steer. Missing: it can (Cavvy's own models, Claude Code, Codex).
     */
    steers?: false;
}

export interface AccountInfo {
    invalid?: boolean;
    id: string;
    name: string;
    folder: string;
    managed: boolean;
    signedIn?: boolean;
    description?: string;
    email?: string;
    plan?: string;
    /** Signed in with an API key: usage is billed to that key, so there's no plan to show. */
    apiKey?: boolean;
    /** Not signed in, but usable on its free models (OpenCode): offered a sign-in all the same. */
    free?: boolean;
    /** A Cavvy-made account's folder keeps some entries of its own instead of linking Default's. */
    sharing?: string;
}

export interface ProviderInfo {
    id: string;
    name: string;
    kind: string;
    configured: boolean;
    /** Where the key comes from: env, keychain or file; "gcloud" for Vertex; "local" for keyless servers. */
    source?: string;
    masked?: string;
    keyUrl?: string;
    local?: boolean;
    custom?: boolean;
    search?: boolean;
    requiresKey: boolean;
    /** Used through the user's own installed CLI and plan (Claude Code, Codex) instead of a key. */
    agentCli?: {
        accounts?: AccountInfo[];
        defaultAccount?: string;
        installed: boolean;
        /** The program it runs (its saved path, else the one on PATH): an instance without a path of its own runs it too. */
        path?: string;
        /** The CLI's own sign-in command, for when it isn't signed in. */
        signIn: string;
        /** Cavvy can run that sign-in itself and show it in the window (providers.signIn); the others' is in a terminal. */
        signInHere?: true;
        install: string;
        /** Settings can install it, in a terminal (CliInfo.installCommand). */
        installable?: boolean;
        /** Its install by sync is running there now, or failed with this. */
        installing?: boolean;
        installError?: string;
        /** What the plan is called in buttons ("Claude subscription", "ChatGPT plan"). */
        plan: string;
        /** It can have accounts besides Default (false: an ACP agent, with its own sign-in only). */
        multiAccount?: boolean;
        /** It reports plan limits (false: there's no plan row to show). */
        planLimits?: boolean;
        /** The environment variables it's started with. A secret's value is never sent: only that it's set. */
        env?: AgentEnvVar[];
        /** Its named instances (src/providers/instances.ts), each a provider of its own in the model picker. */
        instances?: AgentInstanceInfo[];
    };
}

/** What a window shows of a CLI's sign-in: a sign-in card's steps, without what a session adds. */
export type CliSignInView = Omit<SignInInteraction, "kind" | "id" | "toolId" | "machine">;

/** A CLI's sign-in started from a window (providers.signIn). */
export interface CliSignIn {
    provider: string;
    /** How it stands now; left out as it ends. */
    view?: CliSignInView;
    /** in: signed in, and turned on. later: the user put it off. stopped: no window was left to show it. */
    end?: "in" | "later" | "stopped";
    /** It's signed in, but couldn't be turned on: why. */
    error?: string;
}

/** A named instance of an agent CLI: "Claude Code · OpenRouter". */
export interface AgentInstanceInfo {
    /** Its provider id (claude-code@openrouter). */
    id: string;
    /** Its own name ("OpenRouter"). */
    name: string;
    path?: string;
    args?: string[];
    env: AgentEnvVar[];
    /** Model ids offered besides the ones the CLI lists. */
    models?: string[];
}

/** What a named instance is set up with, as Settings sends it. */
export interface AgentInstanceInput {
    name: string;
    path?: string;
    args?: string[];
    env?: AgentEnvVar[];
    models?: string[];
}

/** An environment variable an agent CLI is started with (src/providers/agent-env.ts). */
export interface AgentEnvVar {
    name: string;
    /** Left out for a secret: the saved value stays when it's saved again without one. */
    value?: string;
    secret?: boolean;
}

export interface ProviderModels {
    provider: string;
    providerName: string;
    status: "ok" | "cached" | "error" | "offline" | "no-key";
    error?: string;
    billing: Billing;
    models: ModelSummary[];
}

/** Account ids are local metadata, independent of a CLI's private account identity. */
export const planLimitKey = (provider: string, accountId = "default") => JSON.stringify([provider, accountId]);

/** One window of a plan's usage limits (five hours, a week), as an agent CLI reported it. */
export interface LimitWindow {
    /** Stable key: Claude Code's window name (five_hour), Codex's limit and slot (codex:primary). */
    id: string;
    /** "5-hour", "Weekly". */
    label: string;
    /** 0-100; absent when the CLI didn't say. */
    usedPercent?: number;
    /** When it resets (ms since the epoch), when known. */
    resetsAt?: number;
    /** At its limit (true), said not to be (false), or not said (then a full window is taken to be). */
    reached?: boolean;
    /** When this window was last reported (ms), when it's older than the plan's report (`at`): kept from an earlier one. */
    at?: number;
    /**
     * Only for a window that counts some models: Claude Code's (Weekly Fable, Opus, Sonnet), the family it covers, a
     * word of their model ids ("fable"); Antigravity's, its model group's name ("Gemini"). Reached, it stops those
     * models, not the plan (plan-meter.ts covers).
     */
    scope?: string;
    /** The ids of the models a window of some models counts, when the CLI lists them (Antigravity's groups): exactly those. */
    models?: string[];
    /**
     * Whether this window's limit is carried past by credits, as the report that named it said:
     * a Codex model's metered limit, a Claude Code rejection's window (PlanLimits.credits is the
     * plan's latest verdict). False stops there, whatever the plan's credits.
     */
    credits?: boolean;
}

/** The model an agent CLI last served an alias as ("default" → "claude-opus-5-5"), on an account. */
export interface ServedModel {
    provider: string;
    accountId: string;
    /** The model id asked for (an alias). */
    model: string;
    /** The model id the CLI said it served. */
    served: string;
}

/** Where the user's plan stands with an agent CLI (Claude Code, Codex): per account, not per session. */
export interface PlanLimits {
    provider: string;
    /** Local account id; omitted reports belong to the default account. */
    accountId?: string;
    windows: LimitWindow[];
    /** The CLI said a limit is reached (true) or that it isn't (false); absent when it didn't say. */
    reached?: boolean;
    /** When the reached limit resets (ms), when known. */
    resetsAt?: number;
    /**
     * Past a reached limit, turns go on, billed to credits: Codex's credits, Claude Code's extra
     * usage. False when the CLI said they won't (none, or a turn stopped on the limit anyway);
     * absent when it didn't say.
     */
    credits?: boolean;
    /** Account credits, independent of whether they can be spent. Kept in memory only. */
    creditBalance?: { amount: string; at: number };
    /** When it was reported (ms). */
    at: number;
}

export interface AccountsMethods {
    "models.list": { params: { refresh?: boolean }; result: ProviderModels[] };
    "accounts.list": { params: { provider: string; refresh?: boolean }; result: AccountInfo[] };
    "accounts.add": { params: { provider: string; id: string; name: string; folder?: string }; result: AccountInfo };
    "accounts.rename": { params: { provider: string; id: string; name: string }; result: null };
    "accounts.remove": { params: { provider: string; id: string; confirmedFolder: string }; result: null };
    "accounts.setDefault": { params: { provider: string; id: string }; result: null };
    "providers.list": { params: Record<string, never>; result: ProviderInfo[] };
    /** `model`: the default model it set, when there was none yet. */
    "providers.setKey": { params: { provider?: string; key: string }; result: { provider: string; masked: string; warning?: string; model?: string } };
    "providers.removeKey": { params: { provider: string }; result: { reset: ModelSettingName[] } };
    /** Turn on an agent CLI provider after checking (with the CLI) that it's installed and signed in. */
    "providers.connectCli": { params: { provider: string }; result: { description: string; warning?: string; model?: string } };
    /**
     * Signs an agent CLI in on this machine, with its own sign-in, and turns it on: Cavvy runs the command and this
     * window is sent how it stands (the `providers.signIn` event) until it ends, at once when it's signed in already.
     * Refused ("unsupported") for a CLI whose sign-in Cavvy can't run itself.
     */
    "providers.signIn": { params: { provider: string }; result: null };
    /** A step the user took in one: starting over, putting it off, or the code its page gave. */
    "providers.signInAct": { params: { provider: string; action: SignInAction }; result: null };
    /**
     * Installs an agent CLI on this machine with its own installer, in the background: providers.list says while it
     * runs (`installing`) and why it failed (`installError`). One that failed before is tried again.
     */
    "providers.install": { params: { provider: string }; result: { installed: boolean } };
    /** Set all of an agent CLI's environment variables (those left out are removed). It has to be turned on. */
    "providers.setEnv": { params: { provider: string; vars: AgentEnvVar[] }; result: null };
    /** Add a named instance of an agent CLI (`base`: claude-code, codex, …); its models are listed with its setup. */
    "providers.addInstance": { params: AgentInstanceInput & { base: string }; result: { id: string } };
    "providers.updateInstance": { params: AgentInstanceInput & { id: string }; result: { reset: ModelSettingName[] } };
    /** Its running turns go on; a session on it then asks for another model. */
    "providers.removeInstance": { params: { id: string }; result: { reset: ModelSettingName[] } };
}
